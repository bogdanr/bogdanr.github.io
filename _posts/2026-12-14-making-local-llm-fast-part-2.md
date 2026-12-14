---
layout: post
title: "Making local LLM fast, part 2: the GPU"
description: "How I got a 35B model on an Intel laptop from 7.6 to 11 tokens per second, and why its GPU runs faster when a CPU core stays busy"
category: "Programming"
tags: [LLM, llama.cpp, Vulkan, GPU, Performance, Fono]
---

In [part 1](/programming/2026/06/10/making-local-llm-fast.html) I made [Fono](https://github.com/bogdanr/fono)'s local model answer faster by not reading the same prompt again for every request. That one was about prefill. This time let's see what we can do about the other half, generating the answer one token at a time, on the GPU that pretty much every laptop comes with.

The model is Qwen4-35B-A3B, quantized to about 2 bits per weight so it fits in 16 GB of RAM next to everything else. The laptop has an i7-1255U with Intel Iris Xe graphics, so nothing fancy, there are millions of these out there. Upstream llama.cpp generates 7.6 tokens per second on it and I was hoping for at least 10. We'll end up at **11.1**, with the same model and the same output quality.

It took two changes. The first one is a set of GPU kernels tuned for this chip. The second one is an 11-line patch that keeps a CPU core busy while the GPU works. I found it by accident and it took me a few days to understand it, because the speed kept changing between runs when I hadn't touched anything. I also got quite a few measurements wrong along the way, so I'll go through how I measured too.

### How a token is generated

Let's see quickly how a token gets made, because we need it for everything that follows.

A language model is basically a big pile of matrices. To generate a token, llama.cpp turns the previous token into a vector of numbers and passes it through every layer of the model. Each layer multiplies that vector by a few weight matrices. When the model writes an answer it does this for one token at a time, so every multiplication is a matrix times a vector. Each weight is read once, used for one multiplication and one addition, and then it's not needed until the next token.

Qwen4-35B-A3B has 35 billion weights but it only uses about 3 billion for each token (that's the "A3B" in the name). It can do that because it's a mixture-of-experts model. Each of its 40 layers combines always-on parts (attention and a shared expert) with 256 small networks called experts. My trimmed file keeps 224 of them. A small router picks 8 experts for each token and the rest are skipped.

The original model stores each weight as a 16-bit number. That would never fit, so my file stores the experts in about 2 bits per weight, in formats called IQ2, and the always-on layers in 4 to 6 bits because they affect quality more. IQ2 is quite clever. It doesn't store the numbers, it stores short codes, and each code points to one of 256 to 1,024 patterns in a table called a codebook. The GPU looks the patterns up just before it multiplies.

llama.cpp turns all of this into a graph of 3,204 operations per token and its Vulkan backend sends them to the GPU in 24 batches. The CPU needs about 7.5 ms for this. Then it waits about 100 ms for the GPU to finish, picks the next word and starts again. Below you can see it for each word of a short message, 40 times slower than real time:

<div id="flg-token" class="flg-widget"></div>

As you can see, the CPU does nothing for most of each token.

### How I measured

Benchmarking on a laptop is harder than I thought and I got it wrong a few times. This is what I ended up doing:

- Alternate the builds (A, B, A, B) and look at two rounds at least. The results on this laptop drift by about 5% from one day to the next and with temperature, so I only compare runs from the same session.
- Pin the GPU clock when tuning kernels, otherwise we measure the frequency governor and not the code. On Intel it's `gt_min_freq_mhz` and `gt_max_freq_mhz` in sysfs.
- Time the kernels inside the real graph. A kernel timed alone with `test-backend-ops perf` looks 25-45% faster than it really is, because the same weights stay in the cache between runs. The serial profiler from llama.cpp makes the slow formats look even slower than they are. The concurrent one (`GGML_VK_PERF_LOGGER_CONCURRENT=1`) writes timestamps inside the real graph and its numbers add up to the real time per token, so that's the one to use.
- Keep an eye on the temperature. A kernel benchmark keeps one CPU core at full turbo, after 40 seconds the laptop is at 98 °C and the firmware lowers the GPU clock to 650 MHz, even if we pinned it in sysfs. I lost a day with timings that jumped every half a minute between two values 20-30% apart before I figured this out.
- Ask the shader compiler what it did. With `GGML_VK_PIPELINE_STATS` Mesa prints how many registers each shader uses and how many values it spills to memory. One shader needed 203 registers on a GPU that has 128 and spilled 112 values. A profiler tells you that a shader is slow but it doesn't tell you why.
- Check the output too, not only the speed. Every kernel change passed the backend tests from llama.cpp and a KL-divergence test against an 8-bit reference.

### What limits the speed

In part 1 I said that token generation is limited by how fast the weights come out of RAM. That's true on a CPU but not on this GPU.

Each token reads about 1.9 GB of weights, so at 8 tokens per second that's 15 GB/s. The memory of this laptop does about 30 GB/s in a plain copy and the GPU itself reads 42 GB/s on simple 8-bit weights, so the memory is fine. On the other hand, `intel_gpu_top` shows the GPU 86-98% busy at its highest clock. So the GPU is the bottleneck.

Let's see where the time goes with upstream llama.cpp and the clock pinned at 1000 MHz:

| Work | ms per token | Weights read at |
| --- | ---: | ---: |
| Experts, 8 of 224 per layer (2-bit IQ) | 28 | 6-14 GB/s |
| Attention and gate projections (4-bit) | 15 | 29 GB/s |
| Linear-attention output (6-bit) | 10 | 27 GB/s |
| Output head, a score for each of 248,320 tokens | ~10 | |
| About 1,500 small operations (norms, activations) | ~10 | |
| Hyper-connections, which mix the layer's residual streams | 14.5 | 12 GB/s (one half) |
| Attention query (6-bit) | 5 | 31 GB/s |
| Router and expert selection | 6 | |

I rounded these and they come from an earlier run than the tables below, so the totals are a bit different.

The experts take more than a quarter of the time and they are only 14% of the bytes, so their kernels read weights at a fraction of what the GPU can do. I find it easier to count weights per second instead of bytes. Every good kernel on this GPU does about 50 billion weights per second, whatever the format. A token needs about 3.2 billion multiplications, so at 1000 MHz we can't go below 65 ms or so. Upstream takes 126 ms, so there is a lot to gain from better kernels.

### What's a kernel

No, not the Linux kernel :) On a GPU, a kernel is a small function which the GPU runs thousands of times at once, each copy on a different piece of the data. Each of those 3,204 operations runs as a kernel. One multiplies a matrix by a vector, another one normalizes a vector, another one picks the 8 experts.

A copy is called a thread and threads run in groups called workgroups. The threads from a workgroup run together on one of the 96 execution units of the GPU and they share a small and fast memory. How a kernel splits the work between workgroups and threads decides most of its speed, and the best split is different from chip to chip. Press the first button to see a plain matrix-vector kernel:

<div id="flg-kernel" class="flg-widget"></div>

### The kernel changes

Now press the second button. That's what the expert kernel from llama.cpp does with the 2-bit formats. Each workgroup first copies the whole codebook (1 to 8 KB) into its shared memory and then multiplies only 4 rows of weights, which is about 2 KB. For IQ2_S it copies three times more codebook than weights, and it does it again for every 4 rows. On a big GPU this probably doesn't matter, but on this one the copying takes most of the time.

The third button is what I changed. One workgroup copies the codebook once and its 8 groups of threads use that copy for 8 or 16 rows each, so 64 or 128 rows share one copy. I also tried to skip the copy completely and read the codebook straight from memory. That was 2.5 times slower, so I guess this GPU really doesn't like scattered reads.

There are three smaller changes too:

- The kernels for the K-quant formats, used by the always-on layers, now do 8 rows per workgroup instead of 2.
- llama.cpp can multiply quantized weights in two ways. It can convert them to floats first, or it can multiply them as integers with the 8-bit dot-product instructions of the GPU. Which one is faster depends on the chip, so I just timed each shape and picked the faster one for each format:

| Weights, shape | Convert to float | Integer dot product |
| --- | ---: | ---: |
| Q4_K, 2048×12288 | **299 µs** | 392 µs |
| Q6_K, 4096×2048 | **121 µs** | 210 µs |
| Q8_0, 512×2048 | 57 µs | **32 µs** |

- I rewrote the shader that picks the 8 experts (the one with 203 registers) so it fits. Somebody upstream fixed the same shader in the meantime, so that one is already in llama.cpp.

GPU time per token, with the clock pinned at 1000 MHz:

| Step | ms per token |
| --- | ---: |
| Upstream | 126 |
| One codebook copy for more rows, kernel choice per format | 106 |
| More rows per workgroup for K-quants | 100 |
| Expert selection and a small fusion (both upstream now) | 97 |
| Row counts tuned per format for this GPU | 94 |

So we have 25% less GPU time per token and the KL test can't tell the difference in the output. On current llama.cpp that takes us from 7.6 to 8.4 tokens per second. That's only 11% more and I was expecting something closer to 25%.

### Capping the CPU frequency

The results were pretty noisy, so I started ruling things out, and one of the things I tried was limiting the CPU frequency. I was expecting nothing to happen.

| CPU setting | Tokens/s |
| --- | ---: |
| Default, turbo up to 4.7 GHz | 8.5-9.2 |
| Max 3.5 GHz | 8.8 |
| Max 1.7 GHz | 9.6 |
| Max 1.0 GHz | 10.7 |
| Turbo off | 9.5-10.7 |

WTF is this?! The slower I make the CPU, the faster the GPU gets.

It's not the CPU's own work. That takes 7.5 ms per token at full speed and 13 ms at 1 GHz, and both are small next to the 100 ms of the GPU. So I traced the i915 graphics driver with ftrace to see what the GPU is doing. With the CPU at full speed the GPU finished one of its 24 batches every 4.9 ms. With the CPU at 1 GHz it finished one every 3.95 ms. The batches did the same work and the slowdown was spread evenly over the whole token.

Then I found something else which gave about the same speed-up, changing how llama.cpp waits for the GPU. Normally the waiting thread sleeps until the GPU signals that it's done. I made it check every 20 µs instead and the build went from 8.8 to 10.5 tokens per second. This was on a Tuesday and I started writing it up as the fix.

### The logging loop

On Friday I ran the same build again and it wasn't fast anymore. I got 8.7-10.0 tokens per second with the 20 µs checks and 8.8-9.1 with turbo off. I didn't change anything in between, at least not that I know of, so I started checking what else could have changed:

| Suspect | Result |
| --- | --- |
| llama.cpp (three versions, old and new) | all slower by the same amount |
| Linux kernel, updated on Thursday | the old kernel gave the same numbers |
| Mesa, GPU firmware, CPU microcode | unchanged |
| Swapping | only while the model loads |
| GPU clock and throttling | 1250 MHz, no throttle flags |
| Temperature | normal |

I didn't find anything there. To see the GPU clock and the power while the benchmark runs, I made a small shell loop that prints them once a second. With that loop running and turbo off the benchmark gave 10.88 tokens per second, which is about 2 more than without it, and I got almost the same number every time I ran it. So the loop that I made for watching the GPU was making the GPU faster.

The loop starts about 25 short processes per second (`cat`, `awk`, `date`). On Tuesday I had a few loops like this one running and some other programs too. I didn't write down which, so I can't say exactly what made Tuesday fast.

Next I wanted to know what kind of background work makes the difference, so I ran different things next to the benchmark:

<div id="flg-clues" class="flg-widget"></div>

Threads that wake up hundreds of times per second help very little and so does a loop that keeps one core busy 10% of the time. If the loop keeps the core busy 30% of the time the GPU is 25% faster, and it's the same if I start a tiny process 40 times per second. If I force the GPU to stay awake it gets slower. So I think the number of wake-ups doesn't matter and the GPU going to sleep is not the problem either. It looks like the GPU is fast as long as at least one CPU core keeps running.

### C-states

To save power, a laptop chip puts its idle parts to sleep in steps called C-states. An idle core goes from C0 (running) to C1, then C6 and deeper. Each step saves more power and takes longer to wake up from. The GPU has something similar called RC6. The cores, the GPU, the cache and the memory controller are all on the same chip, and when every core is idle the whole chip can go into package C-states (PC2 and deeper) and switch off some of the parts they share. The GPU can keep working while the package is in PC2.

Now remember what the CPU does during a token. It works for 7.5 ms and then it has about 100 ms with nothing to do. If no other program is running, every core goes idle. This is what `turbostat` shows:

| | GPU in RC6 | Package in PC2 | Tokens/s |
| --- | ---: | ---: | ---: |
| All cores idle while the GPU works | 4.2% | 2.6% | 8.8 |
| One core kept busy | 0.0% | 0.0% | 11.0 |

Every fast configuration I tried spent no time at all in these states and every slow one spent a few percent in both. Here they are side by side:

<div id="flg-race" class="flg-widget"></div>

I can't really explain how a few percent of the time in PC2 costs 20% of the speed. The trace shows that every batch runs slower, it's not that batches wait longer to start. Keeping only the GPU awake doesn't help, so it's not RC6 alone. My guess is that the chip keeps stepping down and back up whenever the cores are idle and the GPU waits for memory, and that this costs more than the residency numbers show. If you know Intel's power management well, please tell me what's really going on.

### The fix

The Vulkan backend from llama.cpp already does part of this. While the GPU works, the waiting thread sleeps in `vkWaitForFences` on an "almost ready" fence, which the GPU signals after about 80% of the graph. For the last 20% the thread spins, meaning it checks the final fence in a tight loop so it notices right away when the GPU is done. With a separate graphics card a sleeping CPU doesn't hurt anybody, so it makes sense.

My 20 µs checks from Tuesday were close to that, but with nothing else running the cores still counted as idle between the checks. So we go all the way and spin for the whole token, which keeps one core running. The patch adds a flag that skips the "almost ready" fence, so the loop that is already there spins for the whole graph. The flag is on by default only for Intel Xe-LP integrated GPUs (Tiger Lake, Alder Lake and Raptor Lake laptops) and `GGML_VK_SPIN_WAIT=0` or `1` overrides it on any GPU. The patch is 11 lines.

| Upstream llama.cpp + this patch, Iris Xe | Sleeping | Spinning |
| --- | ---: | ---: |
| Qwen4-35B-A3B, llama-bench | 7.34 tok/s | 8.56 (+17%) |
| Gemma-4 26B-A4B, llama-bench | 6.8-7.2 | 7.7-8.8 (+13-22%) |
| Gemma-3 4B (small, not MoE), llama-bench | 11.6-11.7 | 12.1-12.2 (+4%) |
| Qwen4 through llama-server, 52-200 token answers | 6.9-7.4 | 8.0-8.5 (+14-18%) |

Prompt processing doesn't change, the CPU is busy during that anyway. The big mixture-of-experts models gain the most and the small dense one gains very little. I don't know why.

I also tried it on a newer Lunar Lake laptop (Arc 140V). There it does almost nothing (−3% to +5%) and the extra power pushes the chip into its lower power limit, which then slows the GPU down. So on that one the flag stays off.

### Energy per token

A core spinning in a loop sounds like a good way to waste the battery, so I measured that too. The chip draws about 5 W more, but the work is also done sooner, and for the battery what counts is the energy per token, watts times seconds. This laptop reports the power of the whole platform through RAPL `psys`, not only the chip, so I used that:

<div id="flg-energy" class="flg-widget"></div>

Across the three models spinning uses 0 to 9% more energy per token, and 4% for Qwen4. If we also count the idle laptop until the slower run finishes it's 6%, because the laptop still draws 3.8 W when it does nothing. So the answer comes 14% sooner for 4-6% more energy.

### The numbers

Same laptop, same model, `llama-bench` token generation:

<div id="flg-results" class="flg-widget"></div>

| Iris Xe, Qwen4-35B-A3B | Tokens/s |
| --- | ---: |
| Upstream llama.cpp | 7.55-7.60 |
| + kernels for Xe-LP | 8.33-8.51 |
| + spinning while waiting | 8.76-8.88 |
| + both | **10.95-11.21** |

The two changes help each other. The kernels cut the GPU time by 25% but most of that only shows up once the chip stays out of PC2. With both, a 100-token answer takes 9 seconds instead of 13.

Just for comparison, the Lunar Lake laptop runs the same model at 27-28 tokens per second with upstream llama.cpp, and its kernels already run close to the speed of its memory. Neither change does anything there. I guess three years of Intel GPUs make a big difference :)

I'm sending both changes to llama.cpp. Once they are merged, Fono gets them with its next llama.cpp update.

### Replicate it yourself

The machine is an Intel i7-1255U (Iris Xe, 96 EUs) with 16 GB LPDDR5-5200, Ubuntu 26.04, kernel 7.0 and Mesa 26.0.8. The model is [`qwen4-35b-a3b-asym-k224.gguf`](https://huggingface.co/bogdan-radulescu/qwen4-35B-A3B-asym-GGUF).

You don't need my patch to see this, any llama.cpp build will do. Run a benchmark, then run it again with a small busy loop in the background:

```
llama-bench -m qwen4-35b-a3b-asym-k224.gguf -ngl 99 -lm mmap -p 0 -n 128 -r 3

python3 -c '
import time
while True:
    t = time.perf_counter()
    while time.perf_counter() - t < 0.003: pass   # busy 3 ms
    time.sleep(0.007)                             # idle 7 ms
' &
llama-bench -m qwen4-35b-a3b-asym-k224.gguf -ngl 99 -lm mmap -p 0 -n 128 -r 3
kill %1
```

On my laptop upstream llama.cpp goes from 7.4-7.7 tokens per second to 8.8-8.9 with the loop running.

To see the C-states, run this as root next to the benchmark:

```
turbostat --quiet --Summary --interval 4 --show Busy%,GFX%rc6,Pkg%pc2,PkgWatt,GFXWatt
```

With the patch, `GGML_VK_SPIN_WAIT=0` and `GGML_VK_SPIN_WAIT=1` switch between the two behaviours on any GPU, so you can check if your laptop has the same problem. If you have a Tiger Lake, Alder Lake or Raptor Lake laptop, let me know what you get. I'd also like to know if AMD laptops do the same thing.

### Takeaways

1. **On a laptop GPU the memory is not always what limits token generation.** Compare bytes and weights per second with what the hardware can do before you decide what to optimize.
2. **A kernel has to fit the chip.** One that runs fine on a big GPU can spend most of its time copying a lookup table on a small one.
3. **An idle CPU can slow down the GPU next to it.** They share one chip and one power budget, and when all the cores are idle the chip saves power in ways that also seem to slow the GPU.
4. **Monitoring changes what you measure.** A logging loop was worth 25% here, so write down everything that runs during a benchmark.
5. **More power is not the same thing as more energy.** Measure joules per token.

### What next?!

I'd like to do a write up about speculative decoding, where a small model guesses the next few tokens and the big model checks them in one pass. In this case, it makes English faster and Romanian slower and I think the reason is interesting, so that's for the next post. ... but I am not sure it is actually going to happen because there are other things on my plate.

The code is in the [Fono repository](https://github.com/bogdanr/fono) and in the llama.cpp pull requests. GPL-3.0 and MIT.

<link rel="stylesheet" href="/assets/css/fono-llm-gpu.css">
<script src="/assets/js/fono-llm-gpu.js"></script>
