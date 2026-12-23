// Editor lag benchmark. Usage: node e2e/editor-lag.mjs [--load] [--profile] [--only=100k,rich] [--out=file.json]
// --load measures the first editor open on a slow network with empty caches instead of typing.
// Needs the agent-browser CLI and Node 22+ (global WebSocket). Starts its own server and browser session.
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';

const PORT = process.env.E2E_PORT || 8123;
const CDP_PORT = process.env.E2E_CDP_PORT || 9333;
const CHROME = process.env.E2E_CHROME || 'chromium';
// Launch Chromium ourselves: agent-browser cannot read snap Chromium's DevTools port file (private /tmp) and hangs.
// The snap can only write under ~/snap/chromium/common.
const USER_DATA_DIR = process.env.E2E_USER_DATA_DIR || homedir() + '/snap/chromium/common/feathernote-e2e';
const SESSION = 'feathernote-editor-lag';
const LIBRARY_SIZE = Number(process.env.E2E_LIBRARY_SIZE ?? 500); // other notes in the app; autosave cost depends on it
const KEY_COUNT = 40;
const KEY_INTERVAL_MS = 120;
const args = process.argv.slice(2);
const withProfile = args.includes('--profile');
const loadOnly = args.includes('--load');
const only = args.find(a => a.startsWith('--only='))?.slice(7).split(',');
const outFile = args.find(a => a.startsWith('--out='))?.slice(6);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ab = (...cmd) => execFileSync('agent-browser', ['--session', SESSION, ...cmd], { encoding: 'utf8' }).trim();

const PARAGRAPH = 'Some **bold** text with a [link](https://example.com), `code` and _emphasis_ to look like a normal note line.\n\n';
const RICH = '## Heading\n\n- [ ] task one\n- [x] task two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```js\nconst a = 1; // comment\n```\n\n![img](/icons/none.png)\n\n';
const NOTES = {
	'1k': PARAGRAPH.repeat(9),
	'20k': PARAGRAPH.repeat(180),
	'100k': PARAGRAPH.repeat(900),
	'300k': PARAGRAPH.repeat(2700),
	'rich': (RICH + PARAGRAPH).repeat(200),
	'longline': 'one very long wrapped line of text '.repeat(1500),
};
const PROFILES = [
	{ name: 'desktop', width: 1280, height: 800, mobile: false, cpu: 1, input: 'key' },
	{ name: 'mobile-4x', width: 390, height: 844, mobile: true, cpu: 4, input: 'ime' },
];

async function connect() {
	const { webSocketDebuggerUrl } = await findPageTarget();
	const ws = new WebSocket(webSocketDebuggerUrl);
	await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
	const pending = new Map(), listeners = [];
	let nextId = 0;
	ws.onmessage = ({ data }) => {
		const msg = JSON.parse(data);
		listeners.forEach(listener => listener(msg));
		if (!pending.has(msg.id)) return;
		const { resolve, reject } = pending.get(msg.id);
		pending.delete(msg.id);
		msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
	};
	const send = (method, params = {}) => new Promise((resolve, reject) => {
		pending.set(++nextId, { resolve, reject });
		ws.send(JSON.stringify({ id: nextId, method, params }));
	});
	return { send, onEvent: listener => listeners.push(listener), close: () => ws.close() };
}

async function findPageTarget() {
	const targets = await (await fetch('http://127.0.0.1:' + CDP_PORT + '/json')).json();
	return targets.find(t => t.type === 'page' && t.url.includes(':' + PORT));
}

const percentile = (list, p) => {
	const sorted = [...list].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? null;
};
const round = n => n === null ? null : Math.round(n * 10) / 10;

async function main() {
	const server = spawn('node', ['src/server.js'], { env: { ...process.env, PORT }, stdio: 'ignore' });
	rmSync(USER_DATA_DIR, { recursive: true, force: true });
	mkdirSync(USER_DATA_DIR, { recursive: true });
	const chrome = spawn(CHROME, ['--headless=new', '--no-first-run', '--remote-debugging-port=' + CDP_PORT, '--user-data-dir=' + USER_DATA_DIR, 'about:blank'], { stdio: 'ignore' });
	let cdp;
	try {
		for (let i = 0; i < 60; i++) {
			if (await fetch('http://localhost:' + PORT).then(r => r.ok, () => false)) break;
			await sleep(250);
		}
		for (let i = 0; i < 60; i++) {
			if (await fetch('http://127.0.0.1:' + CDP_PORT + '/json').then(r => r.ok, () => false)) break;
			await sleep(250);
		}
		ab('connect', String(CDP_PORT));
		ab('open', 'http://localhost:' + PORT + '/');
		await sleep(3000);
		cdp = await connect();
		const { send } = cdp;
		const evaluate = async expression => {
			const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
			if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
			return res.result.value;
		};
		const metrics = async () => Object.fromEntries((await send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
		await send('Performance.enable');
		await send('Page.enable');

		const names = Object.keys(NOTES).filter(n => !only || only.includes(n));
		for (const name of names) {
			await evaluate('addNoteDB(' + JSON.stringify({
				id: 'e2e-' + name, title: 'e2e ' + name, content: NOTES[name], tags: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
			}) + ').then(() => 1)');
		}

		await evaluate('(async () => { for (let i = 0; i < ' + LIBRARY_SIZE + '; i++) await addNoteDB({'
			+ 'id: "e2e-lib-" + i, title: "Library note " + i, content: ' + JSON.stringify(PARAGRAPH.repeat(18)) + ', tags: ["tag" + (i % 30)],'
			+ 'createdAt: new Date(Date.now() - i * 1e6).toISOString(), updatedAt: new Date(Date.now() - i * 1e6).toISOString() }); return 1; })()');

		if (loadOnly) {
			const loadResults = await measureLoad(cdp, evaluate);
			if (outFile) writeFileSync(outFile, JSON.stringify(loadResults, null, '\t'));
			return;
		}

		const results = [];
		for (const profile of PROFILES) {
			await send('Emulation.setDeviceMetricsOverride', { width: profile.width, height: profile.height, deviceScaleFactor: 1, mobile: profile.mobile });
			await send('Emulation.setTouchEmulationEnabled', { enabled: profile.mobile });
			for (const name of names) {
				await send('Emulation.setCPUThrottlingRate', { rate: 1 });
				await send('Page.navigate', { url: 'http://localhost:' + PORT + '/?e2e=' + Date.now() });
				await sleep(3500);
				// Warm run: load the CDN scripts first so open time excludes the network
				await evaluate('Alpine.$data(document.body).prepareEasyMDE("warm").then(() => { window.easyMDEInstance = null; return 1; })');
				await send('Emulation.setCPUThrottlingRate', { rate: profile.cpu });

				if (withProfile) {
					await send('Profiler.enable');
					await send('Profiler.start');
				}
				const openMs = await evaluate('(async () => {'
					+ 'const start = performance.now();'
					+ 'await Alpine.$data(document.body).editNote("e2e-' + name + '");'
					+ 'const size = ' + NOTES[name].length + ';'
					+ 'while (!(window.easyMDEInstance?.value().length >= size)) { if (performance.now() - start > 30000) throw new Error("editor did not open"); await new Promise(r => setTimeout(r, 5)); }'
					+ 'await new Promise(r => requestAnimationFrame(() => setTimeout(r)));'
					+ 'return performance.now() - start; })()');
				await sleep(1500);
				const openTop = withProfile ? topFunctions((await send('Profiler.stop')).profile) : undefined;

				await evaluate('(() => {'
					+ 'const cm = easyMDEInstance.codemirror; cm.focus(); cm.setCursor({ line: Math.floor(cm.lineCount() / 2), ch: 5 }); cm.scrollIntoView(null);'
					+ 'window.__lat = []; window.__long = [];'
					+ 'new PerformanceObserver(l => l.getEntries().forEach(e => __long.push(e.duration))).observe({ type: "longtask" });'
					+ 'const el = cm.getInputField();'
					+ 'el.addEventListener("beforeinput", mark, true); el.addEventListener("keydown", mark, true);'
					+ 'let armed = false;'
					+ 'function mark(e) { if (armed) return; armed = true; const t = e.timeStamp; requestAnimationFrame(() => setTimeout(() => { __lat.push(performance.now() - t); armed = false; })); }'
					+ '})()');
				await sleep(500);
				const lengthBefore = await evaluate('easyMDEInstance.value().length');

				if (withProfile) {
					await send('Profiler.enable');
					await send('Profiler.start');
				}
				const before = await metrics();
				for (let i = 0; i < KEY_COUNT; i++) {
					const key = i % 6 === 5 ? ' ' : 'abcde'[i % 6];
					if (profile.input === 'ime') {
						await send('Input.insertText', { text: key }); // same path as soft keyboards: input event without a usable keypress
					} else {
						await send('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key });
						await send('Input.dispatchKeyEvent', { type: 'keyUp', key });
					}
					await sleep(KEY_INTERVAL_MS);
				}
				await sleep(500);
				const after = await metrics();
				const typed = await evaluate('easyMDEInstance.value().length') - lengthBefore;
				const perKey = field => round((after[field] - before[field]) * 1000 / KEY_COUNT);
				const { lat, long } = await evaluate('({ lat: __lat, long: __long })');
				const row = {
					profile: profile.name, note: name, openMs: round(openMs), typed,
					p50: round(percentile(lat, 0.5)), p95: round(percentile(lat, 0.95)),
					taskPerKey: perKey('TaskDuration'), scriptPerKey: perKey('ScriptDuration'),
					layoutPerKey: perKey('LayoutDuration'), stylePerKey: perKey('RecalcStyleDuration'),
					longTasks: long.length, longestTask: round(Math.max(0, ...long)),
				};
				if (withProfile) row.openTop = openTop;
				if (withProfile) row.top = topFunctions((await send('Profiler.stop')).profile);

				// Status bar must catch up after the pause (seeded notes are ASCII, so a simple word match is enough)
				await sleep(1000);
				row.wordsOk = await evaluate('document.querySelector(".editor-statusbar .words").textContent === String(easyMDEInstance.value().match(/[a-zA-Z0-9_]+/g).length)');

				// Autosave stall: what the user feels when the 60 s autosave fires while typing
				await evaluate('__long.length = 0');
				if (withProfile) await send('Profiler.start');
				await evaluate('Alpine.$data(document.body).autosaveCurrentNote().then(() => 1)');
				await sleep(3000);
				if (withProfile) row.autosaveTop = topFunctions((await send('Profiler.stop')).profile);
				row.autosaveLongestTask = round(await evaluate('Math.max(0, ...__long)'));
				row.autosaveBlockedMs = round(await evaluate('__long.reduce((sum, ms) => sum + ms, 0)'));
				row.domNodes = await evaluate('document.querySelectorAll("*").length');

				row.scrollMaxFrameMs = round(await evaluate('(async () => {'
					+ 'const cm = easyMDEInstance.codemirror; let last = performance.now(), max = 0;'
					+ 'for (let i = 0; i < 40; i++) { cm.scrollTo(null, i * 150); await new Promise(r => requestAnimationFrame(r)); const now = performance.now(); max = Math.max(max, now - last); last = now; }'
					+ 'return max; })()'));
				if (withProfile) await send('Profiler.start');
				row.previewMs = round(await evaluate('(async () => { const s = performance.now(); easyMDEInstance.togglePreview(); await new Promise(r => requestAnimationFrame(() => setTimeout(r))); return performance.now() - s; })()'));
				row.previewBlockedMs = round(await evaluate('new Promise(r => { __long.length = 0; setTimeout(r, 1500); }).then(() => __long.reduce((sum, ms) => sum + ms, 0))'));
				if (withProfile) row.previewTop = topFunctions((await send('Profiler.stop')).profile);
				if (!profile.mobile) {
					// Typing with the side-by-side preview open (the toolbar hides it on mobile)
					await evaluate('easyMDEInstance.togglePreview(); easyMDEInstance.toggleSideBySide(); easyMDEInstance.codemirror.focus(); easyMDEInstance.codemirror.setCursor({ line: 0, ch: 0 })');
					await sleep(4000);
					await evaluate('__lat.length = 0; __long.length = 0');
					for (const key of 'sidebyside') {
						await send('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key });
						await send('Input.dispatchKeyEvent', { type: 'keyUp', key });
						await sleep(KEY_INTERVAL_MS);
					}
					await sleep(4000);
					const side = await evaluate('({ lat: __lat, long: __long, ok: document.querySelector(".editor-preview-side").textContent.includes("sidebyside") })');
					row.sideP95 = round(percentile(side.lat, 0.95));
					row.sideBlockedMs = round(side.long.reduce((sum, ms) => sum + ms, 0));
					row.sideOk = side.ok;
				}
				results.push(row);
				console.log(JSON.stringify(row));
			}
		}
		if (outFile) writeFileSync(outFile, JSON.stringify(results, null, '\t'));
	} finally {
		cdp?.close();
		try { ab('close'); } catch { /* already closed */ }
		chrome.kill();
		server.kill();
	}
}

// First editor open with empty caches on a slow phone: right after the app is ready, and after 8 idle seconds
async function measureLoad({ send, onEvent }, evaluate) {
	const results = [], cdnRequests = new Map();
	onEvent(({ method, params }) => {
		if (method === 'Network.requestWillBeSent' && params.request.url.includes('jsdelivr')) cdnRequests.set(params.requestId, 0);
		if (method === 'Network.loadingFinished' && cdnRequests.has(params.requestId)) cdnRequests.set(params.requestId, params.encodedDataLength);
	});
	await send('Network.enable');
	await send('Network.setBypassServiceWorker', { bypass: true });
	await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
	for (const [network, latency, mbps] of [['4g', 150, 1.6], ['fast', 40, 10]]) {
		for (const idleMs of [0, 0, 0, 8000, 8000, 8000]) {
			cdnRequests.clear();
			await send('Network.clearBrowserCache');
			await send('Network.emulateNetworkConditions', { offline: false, latency, downloadThroughput: mbps * 125000, uploadThroughput: 93750 });
			await send('Emulation.setCPUThrottlingRate', { rate: 4 });
			await send('Page.navigate', { url: 'http://localhost:' + PORT + '/?load=' + Date.now() });
			await sleep(500);
			const readyMs = await evaluate('(async () => { while (!(window.Alpine?.$data?.(document.body)?.notes?.length)) await new Promise(r => setTimeout(r, 20)); return performance.now(); })()');
			await sleep(idleMs);
			const row = await evaluate('(async () => {'
				+ 'const long = []; new PerformanceObserver(l => l.getEntries().forEach(e => long.push(e.duration))).observe({ type: "longtask" });'
				+ 'const start = performance.now(); const app = Alpine.$data(document.body); app.editNote("e2e-20k");'
				+ 'while (!window.easyMDEInstance?.codemirror) await new Promise(r => setTimeout(r, 5));'
				+ 'await new Promise(r => requestAnimationFrame(() => setTimeout(r))); const openMs = performance.now() - start;'
				+ 'await new Promise(r => setTimeout(r, 8000));'
				+ 'return { openMs, blockedMs: long.reduce((sum, ms) => sum + ms, 0), longest: Math.max(0, ...long) }; })()');
			const result = { network, idleMs, readyMs: round(readyMs), ...Object.fromEntries(Object.entries(row).map(([k, v]) => [k, round(v)])) };
			result.cdnKB = round([...cdnRequests.values()].reduce((sum, n) => sum + n, 0) / 1024);
			results.push(result);
			console.log(JSON.stringify(result));
		}
	}
	return results;
}

// Inclusive time per function: self time added to every distinct ancestor
function topFunctions({ nodes, samples, timeDeltas }) {
	const byId = new Map(nodes.map(n => [n.id, n]));
	nodes.forEach(n => n.children?.forEach(c => { byId.get(c).parent = n.id; }));
	const self = new Map(), total = new Map();
	const label = n => n.callFrame.functionName + ' ' + n.callFrame.url.split('/').pop().split('?')[0] + ':' + n.callFrame.lineNumber + ':' + n.callFrame.columnNumber;
	samples.forEach((id, i) => {
		const ms = timeDeltas[i] / 1000;
		let node = byId.get(id);
		self.set(label(node), (self.get(label(node)) || 0) + ms);
		const seen = new Set();
		for (; node; node = byId.get(node.parent)) {
			if (seen.has(label(node))) continue;
			seen.add(label(node));
			total.set(label(node), (total.get(label(node)) || 0) + ms);
		}
	});
	const top = map => [...map].filter(([k]) => !/^\((root|idle|program)\)/.test(k)).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, v]) => k + ' ' + round(v));
	return { self: top(self), total: top(total) };
}

await main();
