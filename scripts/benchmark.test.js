'use strict';
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const http = require('node:http');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { laneResult, normalizeConfig, overlappingDecode, peakRate, runBenchmark } = require('../lib/bench');
const { streamRequest } = require('../lib/client');
const { buildBrowserBundle } = require('../lib/browser-bundle');

async function withUpstream(handler, check) {
  const server = http.createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const request = JSON.parse(Buffer.concat(parts));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (event) => res.write(`data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`);
    try {
      await handler(request, send);
    } catch (error) {
      res.destroy(error);
    } finally {
      res.end();
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await check(`http://127.0.0.1:${server.address().port}/v1`);
  } finally {
    server.close();
    server.closeAllConnections?.();
    await once(server, 'close');
  }
}

function openAIChunk(send, count) {
  send({
    choices: [{ delta: { content: 'some text' } }],
    usage: count == null ? null : { completion_tokens: count },
  });
}

function openAIFinish(send, usage) {
  send({ choices: [{ delta: {}, finish_reason: 'stop' }] });
  if (usage) send({ choices: [], usage });
  send('[DONE]');
}

async function run(baseUrl, config = {}, onEvent) {
  const ctl = { id: 'fixture', master: new AbortController() };
  let summary;
  await runBenchmark({ baseUrl, model: 'fixture', concurrency: 2, contextTokens: 1000, ...config }, (ev) => {
    if (ev.type === 'done') summary = ev.summary;
    onEvent?.(ev, ctl);
  }, ctl);
  return summary;
}

test('uses a fixed peak window and one shared batch duration with staggered streams', async () => {
  await withUpstream(async (req, send) => {
    const system = req.messages[0].content;
    if (req.max_tokens === 1) {
      openAIChunk(send, 1);
      openAIFinish(send, { completion_tokens: 1, prompt_tokens: system.includes('<material>') ? 1500 : system.length });
    } else if (!system.includes('<material>')) {
      openAIChunk(send, 4);
      for (const [delay, count] of [[500, 7], [350, 11], [650, 16], [760, 22]]) {
        await sleep(delay);
        openAIChunk(send, count);
      }
      await sleep(400);
      openAIFinish(send, { completion_tokens: 22, prompt_tokens: 100 });
    } else {
      const slow = system.includes('前端移植题库');
      await sleep(slow ? 80 : 20);
      openAIChunk(send, 5);
      await sleep(slow ? 360 : 210);
      openAIChunk(send, 25);
      openAIFinish(send, { completion_tokens: 25, prompt_tokens: 1600, prompt_tokens_details: { cached_tokens: slow ? 0 : 800 } });
    }
  }, async (baseUrl) => {
    const s = await run(baseUrl);
    assert.equal(s.prefill.totalTokens, 3000);
    assert.equal(s.prefill.throughput, 3000 / (s.prefill.wallMs / 1000));
    assert.equal(s.prefill.cachedTokens, null);
    assert.equal(s.single.peak, 9);
    assert.equal(s.single.tokens, 22);
    assert.ok(Math.abs(s.single.speed - 18 / (s.single.chunkGap.avg * 4 / 1000)) < 1e-9);
    assert.equal(s.single.e2eSpeed, 22 / (s.single.wallMs / 1000));
    assert.ok(s.single.wallMs - s.single.chunkGap.avg * 4 >= 350);
    assert.equal(s.decode.totalTokens, 50);
    assert.equal(s.decode.throughput, 50 / (s.decode.windowMs / 1000));
    assert.ok(s.decode.throughput < s.decode.lanes.reduce((sum, lane) => sum + lane.speed, 0));
    assert.equal(s.decode.overlap.tokens, 20);
    assert.equal(s.decode.overlap.throughput, 20 / (s.decode.overlap.windowMs / 1000));
    assert.ok(s.decode.overlap.windowMs < s.decode.windowMs);
    assert.equal(s.decode.cacheHitRate, 0.25);
  });
});

test('counts only token arrivals within one common 8-lane decode window', () => {
  const fast = [[0, 4], [1000, 14], [1000, 19], [2000, 39], [3000, 59]];
  const lastToStart = [[1000, 6], [1500, 11], [2500, 21], [4000, 63]];
  const longTail = [[500, 3], [1000, 8], [2500, 28], [8000, 300]];
  const lanes = [fast, lastToStart, ...Array(6).fill(longTail)];
  assert.deepEqual(overlappingDecode(lanes), { tokens: 175, windowMs: 2000, throughput: 87.5 });
  assert.deepEqual(overlappingDecode([fast, lastToStart, ...Array(6).fill([...longTail, [30000, 800]])]), overlappingDecode(lanes));
  assert.equal(overlappingDecode([fast, [[3000, 5], [4000, 20]]]), null);
  assert.equal(overlappingDecode([fast, null]), null);
});

test('missing and final-only usage produce different available metrics', async () => {
  await withUpstream(async (req, send) => {
    openAIChunk(send);
    if (req.max_tokens > 1) {
      await sleep(20);
      openAIChunk(send);
      openAIFinish(send, { completion_tokens: 32, prompt_tokens: 1000 });
    } else {
      openAIFinish(send);
    }
  }, async (baseUrl) => {
    const s = await run(baseUrl);
    assert.equal(s.prefill.ok, 2);
    assert.equal(s.prefill.throughput, null);
    assert.equal(s.prefill.totalTokens, null);
    assert.equal(s.single.peak, null);
    assert.equal(s.single.continuousUsage, false);
    assert.equal(s.single.speedExact, false);
    assert.ok(s.single.speed > 0);
    assert.equal(s.single.decodeTokens, 31);
    assert.ok(s.single.e2eSpeed > 0);
    assert.equal(s.decode.totalTokens, 64);
    assert.ok(s.decode.throughput > 0);
    assert.equal(s.decode.overlap, null);
    assert.equal(s.decode.overlapReason, 'no_continuous_usage');
    assert.equal(s.decode.continuousUsage, false);
    assert.equal(s.decode.speedExact, false);
    assert.ok(s.decode.avgSpeed > 0);
    assert.ok(s.decode.activeDecodeThroughput > 0);
    assert.ok(s.decode.sumLaneSpeed > 0);
    assert.equal(s.decode.cacheHitRate, null);
  });
});

test('empty and truncated streams cannot be reported as a latency sample', async () => {
  await withUpstream((_, send) => openAIFinish(send, { prompt_tokens: 20, completion_tokens: 1 }), async (baseUrl) => {
    await assert.rejects(run(baseUrl), /未收到文本或推理输出/);
  });
  await withUpstream((_, send) => openAIChunk(send, 1), async (baseUrl) => {
    await assert.rejects(run(baseUrl), /缺少结束事件/);
  });
});

test('a last partial counter is not used as final request usage', async () => {
  await withUpstream(async (_, send) => {
    openAIChunk(send, 2);
    await sleep(30);
    openAIChunk(send, 9);
    openAIFinish(send);
  }, async (baseUrl) => {
    const r = await streamRequest(normalizeConfig({ baseUrl, model: 'fixture' }), { system: 'test', user: 'test', maxTokens: 16 });
    assert.equal(r.ok, true);
    assert.deepEqual(r.marks.map((mark) => mark[1]), [2, 9]);
    assert.equal(r.completionTokens, null);
  });
});

test('an interrupted generation stage cannot publish a batch throughput', async () => {
  await withUpstream(async (req, send) => {
    openAIChunk(send, 1);
    if (req.max_tokens > 1) await sleep(200);
    openAIFinish(send, { completion_tokens: 1, prompt_tokens: 20 });
  }, async (baseUrl) => {
    const s = await run(baseUrl, { runPrefill: false, runSingle: false }, (ev, ctl) => {
      if (ev.type === 'tick' && ev.phase === 'decode' && ev.lanes.some((lane) => lane.c > 0)) ctl.stopDecode();
    });
    assert.equal(s.decode.byUser, true);
    assert.equal(s.decode.overlap, null);
    assert.equal(s.decode.totalTokens, null);
    assert.equal(s.decode.throughput, null);
  });
});

test('Anthropic cache input is included once, with cumulative message_delta usage', async () => {
  await withUpstream((_, send) => {
    send({ type: 'message_start', message: { usage: { input_tokens: 10, cache_creation_input_tokens: 15, cache_read_input_tokens: 25 } } });
    send({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'thought' } });
    send({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 11, input_tokens: 12 } });
    send({ type: 'message_stop' });
  }, async (baseUrl) => {
    const r = await streamRequest(normalizeConfig({ baseUrl, model: 'fixture', format: 'anthropic' }), { system: 'test', user: 'test', maxTokens: 10 });
    assert.equal(r.ok, true);
    assert.equal(r.promptTokens, 52);
    assert.equal(r.cachedTokens, 25);
    assert.equal(r.completionTokens, 11);
    assert.equal(r.marks[0][1], null);
  });
});

test('extra parameters cannot change the workload being measured', () => {
  const config = { baseUrl: 'http://127.0.0.1:12345', model: 'fixture' };
  assert.throws(() => normalizeConfig({ ...config, extraBody: '{"max_tokens":1000}' }), /不能覆盖测速字段/);
  assert.throws(() => normalizeConfig({ ...config, extraBody: '{"n":2}' }), /不能覆盖测速字段/);
  assert.deepEqual(normalizeConfig({ ...config, extraBody: '{"enable_thinking":false}' }).extraBody, { enable_thinking: false });
});

test('the thinking switch sends the selected vLLM template setting for every stage', async () => {
  const requests = [];
  await withUpstream((request, send) => {
    requests.push(request);
    openAIChunk(send, 1);
    openAIFinish(send, { prompt_tokens: 30, completion_tokens: 1 });
  }, async (baseUrl) => {
    const extraBody = { temperature: 0.7, enable_thinking: true, chat_template_kwargs: { enable_thinking: true, other_option: 'keep' } };
    await run(baseUrl, { thinkingMode: 'off', extraBody });
    assert.equal(requests.length, 10);
    assert.ok(requests.some((request) => request.max_tokens === 1));
    assert.ok(requests.some((request) => request.max_tokens === 2048));
    for (const request of requests) {
      assert.equal(request.temperature, 0.7);
      assert.equal(request.enable_thinking, undefined);
      assert.deepEqual(request.chat_template_kwargs, { enable_thinking: false, other_option: 'keep' });
    }
    assert.equal(extraBody.chat_template_kwargs.enable_thinking, true);
  });
});

test('default preserves advanced parameters and official endpoints use their own thinking formats', () => {
  const config = { baseUrl: 'http://127.0.0.1:12345', model: 'fixture' };
  assert.equal(normalizeConfig(config).extraBody, null);
  assert.deepEqual(normalizeConfig({ ...config, thinkingMode: 'default', extraBody: { reasoning_effort: 'low' } }).extraBody, { reasoning_effort: 'low' });
  assert.deepEqual(normalizeConfig({ ...config, thinkingMode: 'on' }).extraBody, { chat_template_kwargs: { enable_thinking: true } });
  assert.deepEqual(normalizeConfig({ ...config, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', thinkingMode: 'off' }).extraBody, { enable_thinking: false });
  assert.deepEqual(normalizeConfig({ ...config, baseUrl: 'https://api.deepseek.com/v1', thinkingMode: 'on' }).extraBody, { thinking: { type: 'enabled' } });
});

test('the browser bundle lists models and completes a benchmark over loopback fetch', async () => {
  const requests = [];
  const browser = {
    AbortController, AbortSignal, TextDecoder, URL, crypto: webcrypto, performance, setTimeout, setInterval, clearInterval,
    fetch: (url, options) => {
      requests.push({ url, options });
      if (url.endsWith('/models')) return Promise.resolve(new Response('{"data":[{"id":"fixture"}]}'));
      return fetch(url, options);
    },
  };
  const bundle = buildBrowserBundle().plain.toString('utf8');
  assert.match(bundle, /Copyright \(c\) OpenAI/);
  assert.match(bundle, /MBPP dataset by Google Research/);
  runInNewContext(bundle, browser);
  await withUpstream((request, send) => {
    openAIChunk(send, 1);
    openAIFinish(send, { completion_tokens: 1, prompt_tokens: 30 });
  }, async (baseUrl) => {
    const client = browser.TokenSpeedDirect;
    const cfg = { baseUrl, model: 'fixture', thinkingMode: 'off', contextTokens: 1000, concurrency: 1, runPrefill: false, runSingle: false };
    assert.equal((await client.listModels(cfg)).join(), 'fixture');
    let summary;
    await client.runBenchmark(cfg, (ev) => {
      if (ev.type === 'done') summary = ev.summary;
    }, { id: 'browser', master: new AbortController() });
    assert.equal(summary.decode.ok, 1);
    assert.equal(summary.config.extraBody.chat_template_kwargs.enable_thinking, false);
    assert.equal(requests.length, 7);
    for (const { url, options } of requests) {
      assert.ok(url.startsWith(baseUrl + '/'));
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      assert.equal(options.targetAddressSpace, 'loopback');
    }
  });
});

test('final empty-delta EOS usage chunk extends marks while duplicate trailing usage does not', async () => {
  await withUpstream(async (_, send) => {
    openAIChunk(send, 1);
    await sleep(60);
    openAIChunk(send, 4);
    await sleep(40);
    // Final EOS token carries empty content delta and increments completion_tokens to 5.
    send({ choices: [{ delta: { content: '' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5 } });
    await sleep(120);
    // Duplicate trailing summary chunk with unchanged completion_tokens must not stretch decode duration.
    send({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 5 } });
    send('[DONE]');
  }, async (baseUrl) => {
    const r = await streamRequest(normalizeConfig({ baseUrl, model: 'fixture' }), { system: 's', user: 'u', maxTokens: 16 });
    assert.equal(r.ok, true);
    assert.equal(r.completionTokens, 5);
    assert.deepEqual(r.marks.map((m) => m[1]), [1, 4, 5]);
    assert.equal(r.gaps.length, 1);
    const out = laneResult(0, r);
    assert.equal(out.speedExact, true);
    assert.equal(out.decodeTokens, 4);
    assert.ok(out.decodeDurationMs >= 80 && out.decodeDurationMs < 180);
    assert.ok(Math.abs(out.speed - 4 / (out.decodeDurationMs / 1000)) < 1e-9);
  });
});

test('MTP multi-token first delta and same-ms batched SSE events compute exact decode speed', () => {
  const mtp = laneResult(0, {
    ok: true,
    error: null,
    tStart: 0,
    tEnd: 650,
    tLastUsage: 600,
    promptTokens: 100,
    completionTokens: 24,
    cachedTokens: 0,
    finishReason: 'stop',
    gaps: [500],
    marks: [[100, 4], [600, 24]],
  });
  assert.equal(mtp.speedExact, true);
  assert.equal(mtp.decodeTokens, 20);
  assert.equal(mtp.speed, 40);

  const batched = laneResult(1, {
    ok: true,
    error: null,
    tStart: 0,
    tEnd: 1120,
    tLastUsage: 1100,
    promptTokens: 100,
    completionTokens: 23,
    cachedTokens: 0,
    finishReason: 'length',
    gaps: [0, 0, 1000],
    marks: [[100, 1], [100, 2], [100, 3], [1100, 23]],
  });
  assert.equal(batched.speedExact, true);
  assert.equal(batched.decodeTokens, 20);
  assert.equal(batched.speed, 20);
  assert.equal(peakRate([[0, 1], [0, 2], [0, 3], [500, 10], [2000, 40]]), 18.5);
});

test('prefill distinguishes effective, uncached compute, and net-of-ping throughput', async () => {
  await withUpstream(async (req, send) => {
    const system = req.messages[0].content;
    if (system.includes('<material>')) {
      await sleep(80);
      openAIChunk(send, 1);
      openAIFinish(send, {
        prompt_tokens: 2000,
        completion_tokens: 1,
        prompt_tokens_details: { cached_tokens: 1500 },
      });
    } else {
      await sleep(10);
      openAIChunk(send, 1);
      openAIFinish(send, { prompt_tokens: system.length, completion_tokens: 1 });
    }
  }, async (baseUrl) => {
    const s = await run(baseUrl, { runSingle: false, runDecode: false });
    assert.equal(s.prefill.totalTokens, 4000);
    assert.equal(s.prefill.cachedTokens, 3000);
    assert.equal(s.prefill.uncachedTokens, 1000);
    assert.equal(s.prefill.cacheHitRate, 0.75);
    assert.ok(Math.abs(s.prefill.uncachedThroughput - s.prefill.throughput * 0.25) < 1e-9);
    assert.ok(s.prefill.netThroughput > s.prefill.throughput);
    assert.ok(s.prefill.netAvgSpeed > s.prefill.avgSpeed);
  });
});

test('concurrent decode separates overlap, active decode, sum of lanes, E2E, early-EOS, and ignore_eos', async () => {
  const seenIgnoreEos = [];
  await withUpstream(async (req, send) => {
    seenIgnoreEos.push({ maxTokens: req.max_tokens, ignoreEos: req.ignore_eos });
    const system = req.messages[0].content;
    if (req.max_tokens === 1) {
      openAIChunk(send, 1);
      openAIFinish(send, { prompt_tokens: 1000, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 0 } });
      return;
    }
    const shortLane = system.includes('Python 题库');
    await sleep(shortLane ? 60 : 80);
    openAIChunk(send, 1);
    const steps = shortLane ? 4 : 14;
    for (let step = 1; step <= steps; step++) {
      await sleep(40);
      openAIChunk(send, 1 + step * 5);
    }
    const finalTokens = 1 + steps * 5;
    send({ choices: [{ delta: {}, finish_reason: shortLane ? 'stop' : 'length' }] });
    send({
      choices: [],
      usage: { prompt_tokens: 1000, completion_tokens: finalTokens, prompt_tokens_details: { cached_tokens: 800 } },
    });
    send('[DONE]');
  }, async (baseUrl) => {
    const s = await run(baseUrl, { runPrefill: false, runSingle: false, ignoreEos: false });
    assert.equal(s.decode.ignoreEos, false);
    assert.equal(s.decode.minTokens, 21);
    assert.equal(s.decode.maxTokens, 71);
    assert.equal(s.decode.earlyEosLanes, 1);
    assert.ok(s.decode.overlap.throughput > s.decode.activeDecodeThroughput);
    assert.ok(s.decode.activeDecodeThroughput > s.decode.throughput);
    assert.ok(s.decode.sumLaneSpeed > s.decode.activeDecodeThroughput);
    assert.ok(s.decode.tailOverlapRatio > 0 && s.decode.tailOverlapRatio < 0.5);
    assert.equal(s.decode.cacheHitRate, 0.8);
    assert.ok(seenIgnoreEos.every((x) => x.ignoreEos === undefined));
  });

  // Also test non-overlapping lanes (fast lane finishes before slow lane's TTFT) + ignore_eos forwarding.
  const ignoreEosRequests = [];
  await withUpstream(async (req, send) => {
    ignoreEosRequests.push({ maxTokens: req.max_tokens, ignoreEos: req.ignore_eos });
    if (req.max_tokens === 1) {
      openAIChunk(send, 1);
      openAIFinish(send, { prompt_tokens: 500, completion_tokens: 1 });
      return;
    }
    const slow = req.messages[0].content.includes('前端移植题库');
    if (slow) {
      await sleep(180);
      openAIChunk(send, 1);
      await sleep(80);
      openAIChunk(send, 17);
      send({ choices: [{ delta: {}, finish_reason: 'length' }] });
      send({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 17 } });
      send('[DONE]');
    } else {
      await sleep(10);
      openAIChunk(send, 1);
      await sleep(60);
      openAIChunk(send, 17);
      send({ choices: [{ delta: {}, finish_reason: 'length' }] });
      send({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 17 } });
      send('[DONE]');
    }
  }, async (baseUrl) => {
    const s = await run(baseUrl, { runPrefill: false, runSingle: false, ignoreEos: true });
    assert.equal(s.decode.ignoreEos, true);
    assert.equal(s.decode.earlyEosLanes, 0);
    assert.equal(s.decode.overlap, null);
    assert.equal(s.decode.overlapReason, 'no_overlap_window');
    assert.ok(s.decode.activeDecodeThroughput > 0);
    assert.ok(s.decode.sumLaneSpeed > 0);
    assert.ok(ignoreEosRequests.filter((x) => x.maxTokens === 1).every((x) => x.ignoreEos === undefined));
    assert.ok(ignoreEosRequests.filter((x) => x.maxTokens > 1).every((x) => x.ignoreEos === true));
  });
});
