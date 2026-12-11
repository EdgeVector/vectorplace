// Actual CI app operation using the runner's Chrome, never a substituted API.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const root = realpathSync(process.argv[2]);
const roots = new Set([realpathSync('/tmp'), realpathSync(process.env.RUNNER_TEMP)]);
if (process.env.GITHUB_ACTIONS !== 'true' || !roots.has(dirname(root)) ||
    !basename(root).startsWith('vp-invite-') || !statSync(root).isDirectory() || statSync(root).uid !== process.getuid()) {
  throw new Error('The browser operation requires its owned CI home.');
}
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
if (!existsSync(chromePath)) throw new Error('The runner Google Chrome is required.');
const profile = mkdtempSync(join(root, 'vp-browser-'));
const pictures = join(process.env.RUNNER_TEMP, 'vectorplace-invite-ui');
mkdirSync(pictures, { recursive: true, mode: 0o700 });
const chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--no-first-run',
  '--no-default-browser-check', '--disable-background-networking', '--remote-debugging-address=127.0.0.1',
  '--remote-debugging-port=0', `--user-data-dir=${profile}`], { detached: true, stdio: 'ignore' });
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const pages = new Map();
const network = new Map();
let socket;
let serial = 0;
let stopPromise;
let invitationForJoin;
const calls = new Map();
const failures = new Set(['cdp_timeout', 'cdp_refused', 'cdp_closed', 'browser_start', 'browser_connect',
  'browser_script', 'browser_button', 'browser_origin', 'browser_page_ready', 'browser_modal',
  'browser_create_progress', 'browser_create_role', 'browser_copy_fallback', 'browser_copy_result', 'browser_offline_error',
  'browser_invitation_preview', 'browser_waiting', 'browser_resume_operation', 'browser_canvas_ready',
  'browser_action', 'browser_cleanup', 'browser_redaction', 'browser_clipboard', 'browser_invitation_missing']);

async function command(method, params = {}, sessionId, timeoutMs = 20000) {
  if (socket.readyState !== WebSocket.OPEN) throw new Error('cdp_closed');
  const id = ++serial;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { calls.delete(id); reject(new Error('cdp_timeout')); }, timeoutMs);
    calls.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}

async function connect() {
  const deadline = Date.now() + 15000;
  const active = join(profile, 'DevToolsActivePort');
  while (!existsSync(active)) {
    if (Date.now() >= deadline || chrome.exitCode !== null || chrome.signalCode !== null) throw new Error('browser_start');
    await delay(100);
  }
  const [port, path] = readFileSync(active, 'utf8').trim().split('\n');
  socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  socket.onmessage = event => {
    const reply = JSON.parse(String(event.data));
    const observed = network.get(reply.sessionId);
    if (observed && ['Network.requestWillBeSent', 'Network.responseReceived'].includes(reply.method)) {
      try {
        const path = new URL((reply.params.request || reply.params.response).url).pathname;
        if (reply.method === 'Network.requestWillBeSent' && path === '/api/invitations/create') observed.createRequests += 1;
        if (reply.method === 'Network.responseReceived') {
          const target = path === '/api/invitations/create' ? observed.createStatuses : path === '/api/invitations' ? observed.listStatuses : null;
          if (target && target.length < 50) target.push(reply.params.response.status);
        }
      } catch { /* Only fixed local paths and numeric HTTP statuses are retained. */ }
    }
    const pending = calls.get(reply.id);
    if (!pending) return;
    calls.delete(reply.id); clearTimeout(pending.timer);
    if (reply.error) pending.reject(new Error('cdp_refused'));
    else pending.resolve(reply.result);
  };
  socket.onclose = () => {
    for (const pending of calls.values()) { clearTimeout(pending.timer); pending.reject(new Error('cdp_closed')); }
    calls.clear();
  };
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error('browser_connect')); });
}

async function evaluate(page, expression, timeoutMs = 20000) {
  const reply = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, page, timeoutMs);
  if (reply.exceptionDetails) throw new Error('browser_script');
  return reply.result?.value;
}

async function wait(page, expression, label) {
  const deadline = Date.now() + 150000;
  while (Date.now() < deadline) {
    try { if (await evaluate(page, expression)) return; } catch { /* Navigation can replace the JS context. */ }
    await delay(100);
  }
  throw new Error(label);
}

async function click(page, selector) {
  const point = await evaluate(page, `(()=>{const e=document.querySelector(${JSON.stringify(selector)}); if(!e||e.disabled)return null; e.scrollIntoView({block:'center'}); const r=e.getBoundingClientRect(); return r.width&&r.height?{x:r.x+r.width/2,y:r.y+r.height/2}:null})()`);
  if (!point) throw new Error('browser_button');
  await command('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point }, page);
  await command('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point }, page);
}

async function fill(page, selector, value) {
  await evaluate(page, `document.querySelector(${JSON.stringify(selector)}).focus()`);
  await command('Input.insertText', { text: value }, page);
}

async function open(name, url) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]*$/.test(url)) throw new Error('browser_origin');
  let page = pages.get(name);
  if (!page) {
    const { targetId } = await command('Target.createTarget', { url: 'about:blank' });
    ({ sessionId: page } = await command('Target.attachToTarget', { targetId, flatten: true }));
    pages.set(name, page);
    network.set(page, { createRequests: 0, createStatuses: [], listStatuses: [] });
    await command('Page.enable', {}, page);
    await command('Runtime.enable', {}, page);
    await command('Network.enable', {}, page);
    await command('Emulation.setDeviceMetricsOverride', { width: 1360, height: 1000, deviceScaleFactor: 1, mobile: false }, page);
  }
  await command('Page.navigate', { url }, page);
  await command('Page.bringToFront', {}, page);
  await wait(page, `document.readyState==='complete' && !!document.querySelector('#btn-canvas-switcher')`, 'browser_page_ready');
  await click(page, '#btn-canvas-switcher');
  await wait(page, `!document.querySelector('#canvas-modal').classList.contains('hidden')`, 'browser_modal');
  await click(page, '#canvas-tab-share');
  return page;
}

async function picture(page, name, timeoutMs = 20000) {
  // The rule covers newly rendered fields too, so polling cannot reveal a
  // token between redaction and capture. No raw form value is saved to disk.
  await evaluate(page, `(()=>{const s=document.createElement('style');s.id='ci-secret-redaction';s.textContent='textarea,#share-link-box{visibility:hidden!important}';document.head.appendChild(s)})()`, timeoutMs);
  try {
    if (!await evaluate(page, `[...document.querySelectorAll('textarea,#share-link-box')].every(e=>getComputedStyle(e).visibility==='hidden')`, timeoutMs)) throw new Error('browser_redaction');
    const { data } = await command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, page, timeoutMs);
    const bytes = Buffer.from(data, 'base64');
    const path = join(pictures, `${name}.png`);
    writeFileSync(path, bytes, { mode: 0o600 });
    return { file: `${name}.png`, sha256: createHash('sha256').update(bytes).digest('hex') };
  } finally {
    await evaluate(page, `document.querySelector('#ci-secret-redaction')?.remove()`, timeoutMs);
  }
}

function pictureName(input, phase) {
  const flow = /^[a-z0-9-]+$/.test(input.flow || '') ? input.flow : 'unknown';
  const role = /^(read|submit|write)$/.test(input.role || '') ? input.role : 'unknown';
  return `${flow}-${role}-${phase}`;
}

function stop() {
  if (stopPromise) return stopPromise;
  stopPromise = (async () => {
    try {
      for (const page of pages.values()) {
        try {
          await command('Page.bringToFront', {}, page);
          await evaluate(page, `navigator.clipboard?.writeText('').catch(()=>{})`);
        } catch { /* The owned server may be gone. */ }
      }
    } finally {
      invitationForJoin = undefined;
      socket?.close();
      try {
        try { process.kill(-chrome.pid, 'SIGTERM'); } catch { /* Already exited. */ }
        const deadline = Date.now() + 5000;
        while (chrome.exitCode === null && chrome.signalCode === null && Date.now() < deadline) await delay(50);
        if (chrome.exitCode === null && chrome.signalCode === null) {
          try { process.kill(-chrome.pid, 'SIGKILL'); } catch { /* Already exited. */ }
          const killed = Date.now() + 5000;
          while (chrome.exitCode === null && chrome.signalCode === null && Date.now() < killed) await delay(50);
          if (chrome.exitCode === null && chrome.signalCode === null) throw new Error('browser_cleanup');
        }
      } finally { rmSync(profile, { recursive: true, force: true }); }
    }
  })();
  return stopPromise;
}

async function action(input) {
  if (input.action === 'close') { await stop(); return { closed: true }; }
  if (input.action === 'create') {
    const page = await open('publisher', input.url);
    await click(page, '#canvas-tab-list');
    await fill(page, '#canvas-create-name', input.name);
    const existing = await evaluate(page, `[...document.querySelectorAll('.invitation-operation[data-operation-id]')].map(e=>e.dataset.operationId)`);
    if (input.selectRole) {
      await evaluate(page, `(()=>{const select=document.querySelector('#canvas-create-role');select.value=${JSON.stringify(input.selectRole)};select.dispatchEvent(new Event('change',{bubbles:true}));return select.value})()`);
      await wait(page, `document.querySelector('#canvas-create-role').value===${JSON.stringify(input.selectRole)}`, 'browser_create_role');
    }
    await click(page, '#canvas-create-btn');
    try {
      await wait(page, `(()=>{const before=new Set(${JSON.stringify(existing)});return [...document.querySelectorAll('.invitation-operation[data-operation-id]')].some(e=>!before.has(e.dataset.operationId))})()`, 'browser_create_progress');
    } catch (error) {
      // Closed flags and a redacted view locate the real failure without form contents.
      error.diagnostic = { ...network.get(page) };
      try { Object.assign(error.diagnostic, await evaluate(page, `(()=>({
        modalVisible:!document.querySelector('#canvas-modal').classList.contains('hidden'),
        listTabActive:document.querySelector('#canvas-tab-list').classList.contains('active'),
        shareTabActive:document.querySelector('#canvas-tab-share').classList.contains('active'),
        createNamePresent:!!document.querySelector('#canvas-create-name').value,
        createDisabled:document.querySelector('#canvas-create-btn').disabled,
        hasVisibleError:!!document.querySelector('#canvas-modal-error').textContent,
        serviceUnavailable:document.querySelector('#canvas-modal-error').textContent.includes('local VectorPlace service is unavailable'),
        operationCount:document.querySelectorAll('.invitation-operation[data-operation-id]').length
      }))()`, 2500)); } catch { error.diagnostic.observationUnavailable = true; }
      // At most five 2.5s CDP waits fit inside the unchanged outer action budget.
      try { error.screenshot = await picture(page, pictureName(input, 'publisher-create-failure'), 2500); }
      catch { error.diagnostic.screenshotUnavailable = true; }
      throw error;
    }
    const operationId = await evaluate(page, `(()=>{const before=new Set(${JSON.stringify(existing)});return [...document.querySelectorAll('.invitation-operation[data-operation-id]')].map(e=>e.dataset.operationId).find(id=>!before.has(id))})()`);
    const screenshot = await picture(page, pictureName(input, 'publisher-create-progress'));
    return { operationId, screenshot };
  }
  if (input.action === 'copy') {
    const page = pages.get('publisher');
    if (!/^[0-9a-f-]{36}$/i.test(input.operationId || '')) throw new Error('browser_action');
    const row = `.invitation-operation[data-operation-id=${JSON.stringify(input.operationId)}]`;
    await wait(page, `(()=>{const e=document.querySelector(${JSON.stringify(row)}+' textarea[aria-label="People invitation"]');return e?.readOnly&&e.value.startsWith('people-invite-v1.')})()`, 'browser_copy_fallback');
    await evaluate(page, `globalThis.__ciCopyToasts=new WeakSet(document.querySelectorAll('#toasts .toast'))`);
    await click(page, row + ' button');
    await wait(page, `[...document.querySelectorAll('#toasts .toast')].some(e=>!globalThis.__ciCopyToasts.has(e)&&(e.textContent.includes('Invitation copied')||e.textContent.includes('Select and copy')))`, 'browser_copy_result');
    const copied = await evaluate(page, `[...document.querySelectorAll('#toasts .toast')].some(e=>!globalThis.__ciCopyToasts.has(e)&&e.textContent.includes('Invitation copied'))`);
    const displayed = await evaluate(page, `document.querySelector(${JSON.stringify(row)}+' textarea[aria-label="People invitation"]').value`);
    if (copied) {
      const origin = await evaluate(page, 'location.origin');
      await command('Browser.grantPermissions', { origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
      invitationForJoin = await evaluate(page, 'navigator.clipboard.readText()');
      if (invitationForJoin !== displayed) throw new Error('browser_clipboard');
    } else invitationForJoin = displayed;
    await evaluate(page, 'delete globalThis.__ciCopyToasts');
    return { mode: copied ? 'clipboard' : 'manual_fallback', invitationSha256: createHash('sha256').update(invitationForJoin).digest('hex'),
      screenshot: await picture(page, pictureName(input, 'publisher-invite-copy')) };
  }
  if (input.action === 'offline') {
    const page = pages.get('publisher');
    await wait(page, `document.querySelector('#canvas-modal-error').textContent.includes('local VectorPlace service is unavailable')`, 'browser_offline_error');
    return { screenshot: await picture(page, pictureName(input, 'publisher-offline-error')) };
  }
  if (input.action === 'preview') {
    const page = await open('recipient', input.url);
    await click(page, '#canvas-tab-list');
    if (!invitationForJoin) throw new Error('browser_invitation_missing');
    await fill(page, '#canvas-join-link', invitationForJoin);
    await fill(page, '#canvas-join-name', input.name);
    const access = input.role === 'read' ? 'Can view' : input.role === 'write' ? 'Can edit any item' : 'Can propose';
    await wait(page, `!document.querySelector('#canvas-join-btn').disabled && ['Invitation and access expire','Publisher:',${JSON.stringify(access)}].every(t=>document.querySelector('#canvas-invitation-preview').textContent.includes(t))`, 'browser_invitation_preview');
    return { screenshot: await picture(page, pictureName(input, 'recipient-preview')) };
  }
  if (input.action === 'join') {
    const page = pages.get('recipient');
    const existing = await evaluate(page, `[...document.querySelectorAll('.invitation-operation[data-operation-id]')].map(e=>e.dataset.operationId)`);
    await click(page, '#canvas-join-btn');
    await wait(page, `(()=>{const before=new Set(${JSON.stringify(existing)});return [...document.querySelectorAll('.invitation-operation[data-operation-id]')].some(e=>!before.has(e.dataset.operationId)&&e.querySelector('strong')?.textContent==='Waiting for publisher')})()`, 'browser_waiting');
    return { operationId: await evaluate(page, `(()=>{const before=new Set(${JSON.stringify(existing)});return [...document.querySelectorAll('.invitation-operation[data-operation-id]')].map(e=>e.dataset.operationId).find(id=>!before.has(id))})()`),
      screenshot: await picture(page, pictureName(input, 'recipient-waiting')) };
  }
  if (input.action === 'ready' || input.action === 'resume') {
    const page = input.action === 'resume' ? await open('recipient', input.url) : pages.get('recipient');
    if (!/^[0-9a-f-]{36}$/i.test(input.operationId || '')) throw new Error('browser_action');
    const row = `.invitation-operation[data-operation-id=${JSON.stringify(input.operationId)}]`;
    if (input.action === 'resume') {
      await wait(page, `!!document.querySelector(${JSON.stringify(row)}+' button')`, 'browser_resume_operation');
      await click(page, row + ' button');
    }
    await wait(page, `document.querySelector(${JSON.stringify(row)}+' strong')?.textContent==='Ready' && document.querySelector('#canvas-name-label').textContent==='Invited canvas'`, 'browser_canvas_ready');
    const screenshot = await picture(page, pictureName(input, input.action === 'resume' ? 'recipient-reopened-ready' : 'recipient-ready'));
    await click(page, '#canvas-modal-close');
    await picture(page, pictureName(input, 'recipient-canvas-ready'));
    return { screenshot };
  }
  throw new Error('browser_action');
}

process.once('SIGTERM', () => { void stop().finally(() => process.exit(0)); });

try {
  await connect();
  for await (const line of createInterface({ input: process.stdin })) {
    let input;
    try {
      input = JSON.parse(line);
      const result = await action(input);
      process.stdout.write(`${JSON.stringify({ id: input.id, result })}\n`);
      if (input.action === 'close') break;
    } catch (error) {
      // Do not emit exception text/CDP replies: they can include form contents.
      process.stdout.write(`${JSON.stringify({ id: input?.id, error: failures.has(error?.message) ? error.message : 'browser_operation_failed',
        ...(error?.diagnostic ? { diagnostic: error.diagnostic, screenshot: error.screenshot } : {}) })}\n`);
    }
  }
} finally { await stop(); }
