// --- Environment-agnostic Globals ---
_GLOBAL = _GLOBAL || (typeof window !== 'undefined' ? window : self);

const BTOA = _GLOBAL.btoa;
const ATOB = _GLOBAL.atob;
const CRYPTO = _GLOBAL.crypto;
const TEXT_ENCODER = TextEncoder;
const TEXT_DECODER = TextDecoder;
const FETCH = _GLOBAL.fetch;
const INDEXED_DB = _GLOBAL.indexedDB;

// --- YAML Helpers with JSON Fallback ---
const YAML = {
	stringify(obj) {
		try {
			return jsyaml.dump(obj, {
				noRefs: true,
				lineWidth: -1,
			});
		} catch (e) {
			console.warn('YAML stringify failed, falling back to JSON:', e);
			return JSON.stringify(obj);
		}
	},
	
	parse(str) {
		try {
			return jsyaml.load(str);
		} catch (e) {
			console.warn('YAML parse failed, falling back to JSON:', e);
			try {
				return JSON.parse(str);
			} catch (jsonError) {
				console.error('Both YAML and JSON parse failed:', jsonError);
				throw jsonError;
			}
		}
	}
};

_GLOBAL.YAML = YAML;

const promiseTimeout = (p, ms=20e3) => Promise.race([
	p,
	new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout')), ms))
]);

const MAX_FAST_SYNC_NOTES = 10;

const pad = (num) => num.toString().padStart(2, '0');

const loadScript = (src, id) => {
	if (typeof document === 'undefined') return Promise.resolve();
	return new Promise((resolve, reject) => {
		if (document.getElementById(id)) return resolve();
		const script = document.createElement('script');
		script.src = src;
		script.id = id;
		script.async = true;
		script.onload = resolve;
		script.onerror = (error) => {
			script.remove(); // a leftover tag would make a retry look loaded
			reject(error);
		};
		document.head.appendChild(script);
	});
};

const loadStyle = (href, id) => {
	if (typeof document === 'undefined') return Promise.resolve();
	return new Promise((resolve, reject) => {
		if (document.getElementById(id)) return resolve();
		const link = document.createElement('link');
		link.href = href;
		link.id = id;
		link.rel = 'stylesheet';
		link.onload = resolve;
		link.onerror = (error) => {
			link.remove();
			reject(error);
		};
		document.head.appendChild(link);
	});
};

// --- Lazy provider loading ---
// Git and Google Drive code loads on first use. The service worker importScripts them up front, so these are no-ops there.
const _assetVersion = () => (typeof document === 'undefined' ? '' : document.querySelector('meta[name="VERSION"]')?.content || '');
const _loadOnce = (load) => {
	let promise = null;
	return () => promise ||= load().catch((error) => {
		promise = null; // allow a retry after a network failure
		throw error;
	});
};

const ensureGit = _loadOnce(async () => {
	if (typeof document === 'undefined' || typeof _GLOBAL.initGit === 'function') return;
	await Promise.all([
		loadScript('/libs/isomorphic-git.min.js', 'isomorphic-git-js'),
		loadScript('/libs/lightning-fs.min.js', 'lightning-fs-js'),
		loadScript('/libs/http.min.js', 'git-http-js'),
	]);
	await loadScript('/git.js?v=' + _assetVersion(), 'git-js');
});

const ensureGDrive = _loadOnce(async () => {
	if (typeof document === 'undefined' || typeof _GLOBAL.gapiLoaded === 'function') return;
	await loadScript('/gdrive.js?v=' + _assetVersion(), 'gdrive-js');
	// The GSI onload hook in index.js may have fired before gdrive.js defined gisLoaded.
	if (_GLOBAL.google?.accounts?.oauth2) _GLOBAL.gisLoaded();
	await loadScript('https://apis.google.com/js/api.js', 'gapi-js');
	_GLOBAL.gapiLoaded();
});

// --- Lazy editor loading ---
const CDN = 'https://cdn.jsdelivr.net'; // keep these URLs in sync with urlsToCache in serviceworker.js
const runWhenIdle = (callback) => (typeof requestIdleCallback === 'function' ? requestIdleCallback(callback, { timeout: 5000 }) : setTimeout(callback, 1500));

// All the editor needs to open
const ensureEasyMDE = _loadOnce(() => Promise.all([
	loadStyle(CDN + '/npm/easymde@2.21.0/dist/easymde.min.css', 'easymde-css'),
	loadScript(CDN + '/npm/easymde@2.21.0/dist/easymde.min.js', 'easymde-js'),
]));

// Math, code highlighting and marked itself: only for previews of notes that use them, and for sharing
const needsPreviewLibs = (text) => text.includes('$$') || /\$[^\n]+\$/.test(text) || text.includes('```mermaid');
const ensurePreviewLibs = _loadOnce(async () => {
	await Promise.all([
		loadScript(CDN + '/npm/marked@16.4.0/lib/marked.umd.min.js', 'marked-js'),
		loadStyle(CDN + '/npm/katex@0.16.23/dist/katex.min.css', 'katex-css'),
		loadScript(CDN + '/npm/katex@0.16.23/dist/katex.min.js', 'katex-js'),
		loadStyle(CDN + '/gh/highlightjs/cdn-release@11.11.1/build/styles/default.min.css', 'highlight-css'),
		loadScript(CDN + '/gh/highlightjs/cdn-release@11.11.1/build/highlight.min.js', 'highlight-js'),
	]);
	await Promise.all([
		loadScript(CDN + '/npm/marked-katex-extension@5.1.5/lib/index.umd.min.js', 'marked-katex-js'),
		loadScript(CDN + '/npm/marked-highlight@2.2.2/lib/index.umd.min.js', 'marked-highlight-js'),
	]);
	marked.use(markedKatex({ throwOnError: false, nonStandard: true }));
	marked.use(markedHighlight.markedHighlight({
		emptyLangClass: 'hljs',
		langPrefix: 'hljs language-',
		highlight(code, lang) {
			if (lang === 'mermaid') return code; // handled by mermaid.run() post-render
			const language = hljs.getLanguage(lang) ? lang : 'plaintext';
			return hljs.highlight(code, { language }).value;
		},
	}));
	marked.initedKatex = true;
});

// 745 KB compressed: only when a preview contains a diagram
const ensureMermaid = _loadOnce(async () => {
	await loadScript(CDN + '/npm/mermaid@11/dist/mermaid.min.js', 'mermaid-js');
	mermaid.initialize({ startOnLoad: false, theme: 'default' });
});

// --- Typing in very long paragraphs ---
const LONG_LINE_LENGTH = 5000;
const LONG_LINE_PAUSE_MS = 400;
const LONG_LINE_MAX_WAIT_MS = 10000;
const TYPING_INPUT_TYPES = ['insertText', 'insertCompositionText', 'deleteContentBackward'];

/**
 * With soft keyboards the browser draws a typed letter itself, then CodeMirror reads it back (80 ms later) and rebuilds the line.
 * Rebuilding a very long line takes longer than the gap between keys, so there wait for a short pause in typing.
 * Uses CodeMirror 5 internals (display.input of the contenteditable input style); EasyMDE is pinned to 2.21.0.
 */
function deferLongLineReads(cm, container) {
	const input = cm.display?.input;
	if (!input?.readFromDOMSoon || !input.updateFromDOM || cm.state.defersLongLineReads) return; // the textarea input style has no such read
	cm.state.defersLongLineReads = true;

	const readSoon = input.readFromDOMSoon;
	const onKeyPress = input.onKeyPress;
	const getValue = cm.getValue;
	let pendingSince = 0;
	let isTyping = false;

	const isInLongLine = () => (cm.getLine(cm.getCursor().line)?.length || 0) > LONG_LINE_LENGTH;
	const isComposing = () => !!input.composing && !input.composing.done;
	const read = () => {
		input.readDOMTimeout = null;
		if (isComposing()) return;
		input.composing = null;
		input.updateFromDOM();
	};
	// Anything that uses the editor's text or cursor must see the letters typed so far
	const flush = () => {
		if (input.readDOMTimeout === null || isComposing()) return;
		clearTimeout(input.readDOMTimeout);
		read();
	};

	input.readFromDOMSoon = () => {
		if (!isInLongLine()) return readSoon.call(input);
		if (input.readDOMTimeout === null) pendingSince = Date.now();
		clearTimeout(input.readDOMTimeout);
		const timeLeft = Math.max(0, pendingSince + LONG_LINE_MAX_WAIT_MS - Date.now());
		input.readDOMTimeout = setTimeout(read, isTyping ? Math.min(LONG_LINE_PAUSE_MS, timeLeft) : 80);
	};
	// iOS and hardware keyboards send a keypress for each letter, which CodeMirror handles with a full rebuild; let the browser type it instead
	input.onKeyPress = (e) => {
		if (e.charCode >= 32 && isInLongLine() && !cm.somethingSelected() && !cm.isReadOnly()) return;
		flush();
		onKeyPress.call(input, e);
	};
	const ensurePolled = input.ensurePolled;
	input.ensurePolled = () => {
		flush();
		ensurePolled.call(input);
	};
	cm.getValue = (...args) => {
		flush();
		return getValue.apply(cm, args);
	};
	const field = cm.getInputField();
	field.addEventListener('beforeinput', (e) => { isTyping = TYPING_INPUT_TYPES.includes(e.inputType); }, true);
	field.addEventListener('blur', flush, true);
	container?.addEventListener('pointerdown', flush, true); // toolbar buttons
}

// --- Crypto Helpers ---

// Helper function to convert buffer to base64
function bufferToBase64(buffer) {
	let binary = '';
	const bytes = new Uint8Array(buffer);
	const len = bytes.byteLength;
	for (let i = 0; i < len; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return BTOA(binary);
}

// Helper function to convert base64 to buffer
function base64ToBuffer(base64) {
	const binary_string = ATOB(base64);
	const len = binary_string.length;
	const bytes = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		bytes[i] = binary_string.charCodeAt(i);
	}
	return bytes.buffer;
}

function hashColor(text) {
	return ((hashText(text) || 128) % 256) + 0;
}

function hashText(text) {
	if (!text?.length) return 0;

	let hash = 5381; // djb2 hash function initial value
	for (let i = 0; i < text.length; i++) {
		hash = ((hash << 5) + hash) + text.charCodeAt(i); // hash * 33 + char
	}
	hash = Math.abs(hash); // Ensure hash is positive

	return hash;
}

async function calculateHash(text) {
	const enc = new TEXT_ENCODER();
	const data = enc.encode(text);
	const hashBuffer = await CRYPTO.subtle.digest('SHA-256', data);
	return bufferToBase64(hashBuffer);
}

// Derives a key from a user ID using PBKDF2.
async function getKey(userId='anonymous', salt) {
	const enc = new TEXT_ENCODER();
	const keyMaterial = await CRYPTO.subtle.importKey(
		'raw',
		enc.encode(userId),
		{ name: 'PBKDF2' },
		false,
		['deriveKey']
	);
	return CRYPTO.subtle.deriveKey(
		{
			name: 'PBKDF2',
			salt: salt,
			iterations: 100000,
			hash: 'SHA-256',
		},
		keyMaterial,
		{ name: 'AES-GCM', length: 256 },
		true,
		['encrypt', 'decrypt']
	);
}

// Encrypts a JSON-stringifiable object.
async function encryptSettings(settings, userId, nostrPrivateKey) {
	const salt = CRYPTO.getRandomValues(new Uint8Array(16));
	const key = await getKey(userId, salt);
	const iv = CRYPTO.getRandomValues(new Uint8Array(12));
	const enc = new TEXT_ENCODER();

	const settingsToEncrypt = { ...settings, nostrPrivateKey };
	const encodedSettings = enc.encode(JSON.stringify(settingsToEncrypt));

	const encryptedContent = await CRYPTO.subtle.encrypt(
		{
			name: 'AES-GCM',
			iv: iv,
		},
		key,
		encodedSettings
	);

	const encryptedPackage = {
		salt: bufferToBase64(salt),
		iv: bufferToBase64(iv),
		content: bufferToBase64(encryptedContent)
	};

	return JSON.stringify(encryptedPackage);
}

// Decrypts the string back into an object.
async function decryptSettings(encryptedString, userId) {
	try {
		const { salt: saltB64, iv: ivB64, content: contentB64 } = JSON.parse(encryptedString);

		const salt = base64ToBuffer(saltB64);
		const iv = base64ToBuffer(ivB64);
		const content = base64ToBuffer(contentB64);

		const key = await getKey(userId, salt);

		const decryptedContent = await CRYPTO.subtle.decrypt(
			{
				name: 'AES-GCM',
				iv: iv,
			},
			key,
			content
		);

		const dec = new TEXT_DECODER();
		const credentials = JSON.parse(dec.decode(decryptedContent));

		credentials.region = credentials.region || credentials.s3Region;
		credentials.bucket = credentials.bucket || credentials.s3Bucket;
		credentials.endpoint = credentials.endpoint || credentials.s3Endpoint;
		credentials.subfolder = credentials.subfolder || credentials.s3Subfolder;
		credentials.nostrPrivateKey = credentials.nostrPrivateKey || '';
		credentials.aiApiKey = credentials.aiApiKey || '';
		credentials.aiApiRoute = credentials.aiApiRoute || '';
		credentials.aiModel = credentials.aiModel || '';

		return credentials;
	} catch (error) {
		console.error('Decryption failed:', error);
		return null;
	}
}

// --- IndexedDB Functions ---
const DB_NAME = 'FeatherNoteDB';
const DB_VERSION = 5;
const NOTE_STORE = 'notes';
const SHARED_CONTENT_STORE = 'shared-content';
const IMAGE_STORE = 'images';
const S3_CREDENTIALS_STORE = 's3-credentials';
const META_STORE = 'meta';

let dbPromise;

const initDB = () => {
	if (dbPromise) {
		return dbPromise;
	}

	dbPromise = new Promise((resolve, reject) => {
		const request = INDEXED_DB.open(DB_NAME, DB_VERSION);

		request.onerror = (event) => {
			console.error('Error opening database:', event.target.error);
			dbPromise = null;
			reject('Error opening database');
		};

		request.onsuccess = (event) => {
			const db = event.target.result;
			db.onclose = () => {
				console.log('Database connection closed.');
				dbPromise = null;
			};
			resolve(db);
		};

		request.onupgradeneeded = (event) => {
			const db = event.target.result;
			console.log('IndexedDB upgrade needed. Creating object stores...');
			if (!db.objectStoreNames.contains(NOTE_STORE)) {
				db.createObjectStore(NOTE_STORE, { keyPath: 'id' });
				console.log(`Object store '${NOTE_STORE}' created.`);
			}
			if (!db.objectStoreNames.contains(SHARED_CONTENT_STORE)) {
				db.createObjectStore(SHARED_CONTENT_STORE, { keyPath: 'id', autoIncrement: true });
				console.log(`Object store '${SHARED_CONTENT_STORE}' created.`);
			}

			if (event.oldVersion < 2) {
				const transaction = event.target.transaction;
				if (!transaction) return;
				const noteStore = transaction.objectStore(NOTE_STORE);
				noteStore.openCursor().onsuccess = (e) => {
					const cursor = e.target.result;
					if (cursor) {
						const note = cursor.value;
						if (!note.tags) {
							note.tags = [];
						}
						cursor.update(note);
						cursor.continue();
					}
				};
			}

			if (event.oldVersion < 3) {
				if (!db.objectStoreNames.contains(IMAGE_STORE)) {
					db.createObjectStore(IMAGE_STORE, { keyPath: 'id' });
					console.log(`Object store '${IMAGE_STORE}' created.`);
				}
				if (!db.objectStoreNames.contains(S3_CREDENTIALS_STORE)) {
					db.createObjectStore(S3_CREDENTIALS_STORE, { keyPath: 'id' });
					console.log(`Object store '${S3_CREDENTIALS_STORE}' created.`);
				}
			}

			if (event.oldVersion < 5) {
				if (!db.objectStoreNames.contains(META_STORE)) {
					db.createObjectStore(META_STORE, { keyPath: 'id' });
					console.log(`Object store '${META_STORE}' created.`);
				}
			}
		};
	});
	return dbPromise;
};

// Generic DB operation function to reduce boilerplate
async function performDBOperation(storeName, mode, operation, ...args) {
	const db = await initDB();
	return new Promise((resolve, reject) => {
		try {
			const transaction = db.transaction([storeName], mode);
			const store = transaction.objectStore(storeName);
			const request = store[operation](...args);

			request.onsuccess = () => resolve(request.result === undefined ? null : request.result);
			request.onerror = (event) => {
				console.error(`Error performing ${operation} on ${storeName}:`, event.target.error);
				reject(`Error performing ${operation} on ${storeName}`);
			};
		} catch (ex) {
			reject(ex);
		}
	});
}

const saveEncryptedSettingsDB = (encryptedSettings, userId) => {
	if (typeof localStorage !== 'undefined') localStorage.setItem('s3-credentials', JSON.stringify({ encryptedSettings, userId }));
	performDBOperation(S3_CREDENTIALS_STORE, 'readwrite', 'put', { id: 's3-credentials', data: { encryptedSettings, userId } });
};
const getEncryptedSettingsDB = async () => {
	try {
		const result = await performDBOperation(S3_CREDENTIALS_STORE, 'readonly', 'get', 's3-credentials');
		if (result && result.data) {
			// If we get data from IndexedDB, make sure localStorage is also up-to-date.
			if (typeof localStorage !== 'undefined') {
				localStorage.setItem('s3-credentials', JSON.stringify(result.data));
			}
			return result.data;
		}
	} catch (error) {
		console.warn('Could not fetch settings from IndexedDB, falling back to localStorage.', error);
	}

	// If IndexedDB fails or returns no data, try localStorage.
	if (typeof localStorage !== 'undefined') {
		const fromStorage = localStorage.getItem('s3-credentials');
		if (fromStorage) {
			try {
				return JSON.parse(fromStorage);
			} catch (error) {
				console.error('Could not parse settings from localStorage.', error);
				return null;
			}
		}
	}

	return null;
};

const getMetaDB = (id) => performDBOperation(META_STORE, 'readonly', 'get', id).then(res => res ? res.value : null);
const setMetaDB = (id, value) => performDBOperation(META_STORE, 'readwrite', 'put', { id, value });

const addImageDB = (image) => performDBOperation(IMAGE_STORE, 'readwrite', 'add', image);
const getImageDB = (id) => performDBOperation(IMAGE_STORE, 'readonly', 'get', id);
const updateImageDB = (image) => performDBOperation(IMAGE_STORE, 'readwrite', 'put', image);
const deleteImageDB = (id) => performDBOperation(IMAGE_STORE, 'readwrite', 'delete', id);
// DEPRECATED: the synced flag alone is not reliable, see synchronizeImages
// const getUnsyncedImagesDB = async () => {
// 	const allImages = await performDBOperation(IMAGE_STORE, 'readonly', 'getAll');
// 	return allImages.filter(img => !img.synced);
// };

const getNotesDB = () => performDBOperation(NOTE_STORE, 'readonly', 'getAll');
const getNoteDB = (id) => performDBOperation(NOTE_STORE, 'readonly', 'get', id);
const getNoteByTitleDB = async (title) => {
	const db = await initDB();
	return new Promise((resolve, reject) => {
		const transaction = db.transaction([NOTE_STORE], 'readonly');
		const store = transaction.objectStore(NOTE_STORE);
		const request = store.openCursor();
		request.onsuccess = (event) => {
			const cursor = event.target.result;
			if (cursor) {
				if (cursor.value.title === title) {
					resolve(cursor.value);
				} else {
					cursor.continue();
				}
			} else {
				resolve(null);
			}
		};
		request.onerror = (event) => reject(event.target.error);
	});
};
const addNoteDB = (note) => performDBOperation(NOTE_STORE, 'readwrite', 'add', note);
const updateNoteDB = (note) => performDBOperation(NOTE_STORE, 'readwrite', 'put', note);
const deleteNoteDB = (id) => performDBOperation(NOTE_STORE, 'readwrite', 'delete', id);

const getSharedContentDB = () => performDBOperation(SHARED_CONTENT_STORE, 'readonly', 'getAll');
const addSharedContentDB = (item) => performDBOperation(SHARED_CONTENT_STORE, 'readwrite', 'add', item);
const clearSharedContentDB = () => performDBOperation(SHARED_CONTENT_STORE, 'readwrite', 'clear');

/** Rejection handler that records the provider as failed, then passes the error on. */
const _markProviderFailed = (failedProviders, provider) => (error) => {
	console.error(`Sync: ${provider} failed:`, error);
	if (failedProviders) failedProviders[provider] = true;
	throw error;
};

const _isIpfsConfigured = (credentials) => !!(credentials?.useDirectIpfs || credentials?.pinataJwt || credentials?.pinataApiKey);

/** The provider settings with every failed provider switched off, so the rest of a sync leaves it alone. */
const _withoutFailedProviders = ({ credentials, nostrPrivateKey, gitCredentials, gdriveStore }, failedProviders) => ({
	credentials: {
		...credentials,
		...(failedProviders.s3 && { secretAccessKey: null }),
		...(failedProviders.ipfs && { useDirectIpfs: false, pinataJwt: null, pinataApiKey: null }),
	},
	nostrPrivateKey: failedProviders.nostr ? null : nostrPrivateKey,
	gitCredentials: failedProviders.git ? { ...gitCredentials, repoUrl: '' } : gitCredentials,
	gdriveStore: failedProviders.gdrive ? { ...gdriveStore, connected: false } : gdriveStore,
});

async function syncDeletedNoteIds({deletedNoteIds, credentials, gitCredentials, gdriveStore}) {
	let remoteLists = [];
	const failedProviders = {};
	const noList = () => null; // the failure is already recorded

	// --- Download Phase ---
	if (credentials?.secretAccessKey) {
		remoteLists.push(await _GLOBAL.downloadDeletedNotesFromS3(credentials).catch(_markProviderFailed(failedProviders, 's3')).catch(noList));
	}
	if (gitCredentials?.repoUrl) {
		remoteLists.push(await _GLOBAL.downloadDeletedNotesFromGit(gitCredentials).catch(_markProviderFailed(failedProviders, 'git')).catch(noList));
	}
	if (gdriveStore?.connected) {
		remoteLists.push(await _GLOBAL.downloadDeletedNotesFromGoogleDrive().catch(_markProviderFailed(failedProviders, 'gdrive')).catch(noList));
	}
	if (credentials?.useDirectIpfs || credentials?.pinataJwt || credentials?.pinataApiKey) {
		remoteLists.push(await _GLOBAL.downloadDeletedNotesFromIPFS?.(credentials).catch(_markProviderFailed(failedProviders, 'ipfs')).catch(noList));
	}

	// DEPRECATED: remoteLists = remoteLists.filter(x => x?.ids?.length) // skipped empty lists, so the first list was never created
	remoteLists = remoteLists.filter(x => Array.isArray(x?.ids)); // drop providers that could not be read

	// --- Merge Phase ---
	// 1. Find the master list (most recent)
	let masterList = { ids: [], updatedAt: '1970-01-01T00:00:00.000Z' };
	if (remoteLists.length > 0) {
		masterList.ids = remoteLists.map(x => x.ids).flat();
	}

	// 2. Merge local and other remote IDs into the master list
	const initialMasterIds = new Set(masterList.ids);
	let finalIds = new Set(initialMasterIds);
	
	// Add local IDs
	deletedNoteIds.forEach(id => finalIds.add(id));
	
	// Add IDs from other non-master remote lists
	remoteLists.forEach(list => {
		if (list !== masterList) {
			list.ids.forEach(id => finalIds.add(id));
		}
	});

	// --- Upload Phase ---
	const finalIdArray = Array.from(finalIds).slice(-100);

	// If no remotes configured, nothing to sync
	if (remoteLists.length === 0) {
		console.log('No remote providers configured, skipping deleted notes sync.');
		return { finalIdArray, hasChanged: false, failedProviders };
	}

	// Check if the merged result differs from any remote
	let hasChanged = false;
	for (const remote of remoteLists) {
		const remoteSet = new Set(remote.ids);
		const remoteMatches = remoteSet.size === finalIdArray.length && finalIdArray.every(id => remoteSet.has(id));
		if (!remoteMatches) {
			hasChanged = true;
			break;
		}
	}

	if (hasChanged) {
		console.log('Deleted notes list has changed, uploading to all providers.');
		const uploadPromises = [];
		// Skip failed providers: never overwrite a list we could not read
		if (credentials?.secretAccessKey && !failedProviders.s3) {
			uploadPromises.push(uploadDeletedNotesToS3(finalIdArray, credentials).catch(_markProviderFailed(failedProviders, 's3')));
		}
		if (gitCredentials?.repoUrl && !failedProviders.git) {
			uploadPromises.push(_GLOBAL.uploadDeletedNotesToGit?.(finalIdArray, gitCredentials).catch(_markProviderFailed(failedProviders, 'git')));
		}
		if (gdriveStore?.connected && !failedProviders.gdrive) {
			uploadPromises.push(_GLOBAL.uploadDeletedNotesToGoogleDrive?.(finalIdArray).catch(_markProviderFailed(failedProviders, 'gdrive')));
		}
		if (_isIpfsConfigured(credentials) && !failedProviders.ipfs) {
			uploadPromises.push(_GLOBAL.uploadDeletedNotesToIPFS?.(finalIdArray, credentials).catch(_markProviderFailed(failedProviders, 'ipfs')));
		}
		await Promise.allSettled(uploadPromises);
	} else {
		console.log('Deleted notes list is already in sync. No upload needed.');
	}

	return { finalIdArray, hasChanged, failedProviders };
}

async function fetchLatestS3FastSync({ credentials, limit = MAX_FAST_SYNC_NOTES, onProgress }) {
	if (!credentials?.secretAccessKey) return { notes: [], metas: [] };
	try {
		if (typeof onProgress === 'function') {
			await onProgress({ type: 'fast-s3-listing' });
		}
		const metas = await promiseTimeout(_GLOBAL.listLatestS3NoteMetadatas?.(credentials, limit), 30000);
		if (!metas?.length) return { notes: [], metas: [] };

		const notes = await promiseTimeout(_GLOBAL.downloadLatestNotesFromS3?.(metas, credentials), 30000);
		if (typeof onProgress === 'function') {
			await onProgress({ type: 'fast-s3-downloaded', noteIds: notes.map((n) => n.id) });
		}
		return { notes, metas };
	} catch (error) {
		console.warn('S3 fast sync failed:', error?.message || error);
		return { notes: [], metas: [] };
	}
}

// Expose fast sync from helpers so app layer can call it before the full sync.
_GLOBAL.fetchLatestS3FastSync = fetchLatestS3FastSync;

const escapeHtml = (value) => String(value ?? '')
	.replace(/&/g, '&amp;')
	.replace(/</g, '&lt;')
	.replace(/>/g, '&gt;')
	.replace(/"/g, '&quot;')
	.replace(/'/g, '&#39;');

_GLOBAL.escapeHtml = escapeHtml;

// --- Shared Inbox merge ---
// The inbox is prepended on every device, so plain last-write-wins drops concurrent shares.
// See docs/p0-share-fixes.md.
const SHARED_INBOX_TITLE = 'Shared Inbox';
const SHARED_INBOX_SYNCED_AT_KEY = 'shared_inbox_synced_at';
const CHECKBOX_PREFIX_RE = /^(\s*[-*+]\s+)\[( |x|X)\]\s*/;

// Search query made only of #tags, e.g. "#shared" or "#shared #image".
const TAG_QUERY_RE = /^#[^\s#]+(\s+#[^\s#]+)*$/;

const isSharedInboxNote = (note) => !!note && note.title === SHARED_INBOX_TITLE && !note.isEncrypted;

const _inboxLineKey = (line) => line.replace(CHECKBOX_PREFIX_RE, '$1').trim();
const _isCheckedLine = (line) => /^\s*[-*+]\s+\[(x|X)\]/.test(line);

/** Line-level union: remote order kept, local-only lines prepended (newest first), checked wins. */
function mergeSharedInboxContent(localContent, remoteContent) {
	const remoteLines = (remoteContent || '').split('\n');
	const localLines = (localContent || '').split('\n');
	const remoteKeys = new Map(remoteLines.map((line, index) => [_inboxLineKey(line), index]));

	const merged = [...remoteLines];
	localLines.forEach(line => {
		const remoteIndex = remoteKeys.get(_inboxLineKey(line));
		if (remoteIndex !== undefined && _isCheckedLine(line) && !_isCheckedLine(merged[remoteIndex])) {
			merged[remoteIndex] = line;
		}
	});
	const localOnly = localLines.filter(line => line.trim() && !remoteKeys.has(_inboxLineKey(line)));
	return [...localOnly, ...merged].join('\n').replace(/\n+$/, '');
}

_GLOBAL.mergeSharedInboxContent = mergeSharedInboxContent;

// Labels that sit under a 2-letter country TLD (co.uk, com.vn). Heuristic, not the full Public Suffix List.
const SECOND_LEVEL_LABELS = ['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go'];
const RESOLVE_URL_TIMEOUT_MS = 4000;

/** Root hostname of a URL: "https://m.youtube.com/x" → "youtube.com", "news.bbc.co.uk" → "bbc.co.uk". */
function getRootHostname(url) {
	let hostname;
	try {
		hostname = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
	} catch (e) {
		return '';
	}
	if (/^[\d.]+$/.test(hostname) || hostname.includes(':')) return hostname; // IP address

	const labels = hostname.split('.');
	const isCountrySecondLevel = labels.length > 2 && labels.at(-1).length === 2 && SECOND_LEVEL_LABELS.includes(labels.at(-2));
	return labels.slice(isCountrySecondLevel ? -3 : -2).join('.');
}

/** Follow redirects via the server (cross-origin redirects are invisible to the browser). Falls back to the input URL. */
async function resolveFinalUrl(url) {
	try {
		const response = await fetch(`/api/resolve-url?url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(RESOLVE_URL_TIMEOUT_MS) });
		if (!response.ok) return url;
		return (await response.json()).url || url;
	} catch (e) {
		return url;
	}
}

/** Final destination of a shared link: redirects (incl. shorteners) followed, tracking params removed. */
async function resolveShareUrl(url) {
	if (!url) return '';
	return removeTrackingParams(await resolveFinalUrl(url));
}

/** Inline "#host" tag for an (already resolved) URL. Empty when there is no URL. */
function getShareHostTag(url) {
	const rootHostname = url ? getRootHostname(url) : '';
	return rootHostname ? ` #${rootHostname}` : '';
}

const INBOX_URL_RE = /https?:\/\/[^\s)\]]+/;

const CONTENT_URL_RE = /(!\[[^\]]*\]\()?(https?:\/\/[^\s)\]>"'`]+)/g;

/** Root hostnames of links in note content (as written, no redirect lookup), deduped. Image embeds are skipped. */
function getContentHostTags(content) {
	const hosts = [...String(content || '').matchAll(CONTENT_URL_RE)]
		.filter(([, imagePrefix]) => !imagePrefix)
		.map(([, , url]) => getRootHostname(url))
		.filter(Boolean);
	return [...new Set(hosts)];
}

/** Append host tags missing from tags (case-insensitive). */
function appendContentHostTags(tags, content) {
	const existing = new Set(tags.map(tag => tag.toLowerCase()));
	return [...tags, ...getContentHostTags(content).filter(host => !existing.has(host))];
}

/** DEPRECATED: single-line item check, replaced by parseInboxItems (items can span several lines).
const isInboxItemLine = (line) => /^\s*[-*+]\s+\S/.test(line) || (INBOX_URL_RE.test(line) && !/^\s*#/.test(line));
*/

const BARE_URL_LINE_RE = /^https?:\/\/\S+$/;

/**
 * Group inbox lines into items. An item starts at a top-level checkbox line, a top-level bullet with a link,
 * or a bare URL line after a blank line; every following line (paragraphs, code fences, link-less sub-bullets)
 * belongs to it until the next item starts. Returns [{ start, end, lines }] with trailing blank lines dropped.
 */
function parseInboxItems(lines) {
	const items = [];
	let current = null;
	let inFence = false;
	lines.forEach((line, index) => {
		const isFence = /^\s*```/.test(line);
		const isPreviousBlank = index === 0 || !lines[index - 1].trim();
		const startsItem = !inFence && (
			/^[-*+]\s+\[( |x|X)\]/.test(line)
			|| (/^[-*+]\s+\S/.test(line) && (INBOX_URL_RE.test(line) || !current))
			|| (BARE_URL_LINE_RE.test(line.trim()) && !/^\s/.test(line) && (isPreviousBlank || !current))
		);
		if (isFence) inFence = !inFence;
		if (startsItem) {
			current = { start: index, end: index, lines: [line] };
			items.push(current);
		} else if (current && (line.trim() || inFence)) {
			current.lines.push(...lines.slice(current.end + 1, index + 1));
			current.end = index;
		}
	});
	return items;
}

/** Drop items whose first line repeats an earlier item (same rule as dedupeInboxLines); a checked copy checks the kept one. */
function dedupeInboxItems(items) {
	const keptByKey = new Map();
	return items.filter(item => {
		const key = _inboxItemKey(item.lines[0]);
		const kept = keptByKey.get(key);
		if (!kept) return keptByKey.set(key, item) && true;
		if (_isCheckedLine(item.lines[0]) && !_isCheckedLine(kept.lines[0])) {
			kept.lines[0] = kept.lines[0].replace(/\[ \]/, '[x]');
		}
		return false;
	});
}

/** Identity of an inbox line: its first URL (ignoring "www." and trailing "/"), else its text without the checkbox. */
const _inboxItemKey = (line) => {
	const url = line.match(INBOX_URL_RE)?.[0];
	if (!url) return _inboxLineKey(line).toLowerCase();
	return url.toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, '');
};

/** Drop repeated inbox items, keeping the first (newest) one; a checked duplicate marks the kept one checked. Blank lines kept. */
function dedupeInboxLines(lines) {
	const keptIndexByKey = new Map();
	const result = [];
	lines.forEach(line => {
		if (!line.trim()) return result.push(line);
		const key = _inboxItemKey(line);
		const keptIndex = keptIndexByKey.get(key);
		if (keptIndex === undefined) {
			keptIndexByKey.set(key, result.length);
			return result.push(line);
		}
		if (_isCheckedLine(line) && !_isCheckedLine(result[keptIndex])) {
			result[keptIndex] = result[keptIndex].replace(/\[ \]/, '[x]');
		}
	});
	return result;
}

/** Put a new item on top of the inbox and remove any older copy of it. */
function prependInboxLine(content, line) {
	return dedupeInboxLines([line, ...(content || '').split('\n')]).join('\n').replace(/\n+$/, '');
}

const SPLIT_RESOLVE_CONCURRENCY = 6;

/** Map with at most `limit` promises in flight, preserving order. */
async function _mapInBatches(items, limit, mapper) {
	const results = [];
	for (let i = 0; i < items.length; i += limit) {
		results.push(...await Promise.all(items.slice(i, i + limit).map(mapper)));
	}
	return results;
}

/** Rewrite an inbox line's first URL to its resolved destination and make sure it carries the #host tag. */
async function _resolveInboxLine(line) {
	const url = line.match(INBOX_URL_RE)?.[0];
	if (!url) return line;
	const resolvedUrl = await resolveShareUrl(url);
	const hostTag = getShareHostTag(resolvedUrl);
	const rewritten = line.split(url).join(resolvedUrl);
	return hostTag && !rewritten.includes(hostTag.trim()) ? rewritten + hostTag : rewritten;
}

const IMAGE_URL_RE = /^(data:image\/[\w.+-]+;base64,[\w+/=]+|https?:\/\/\S+\.(png|jpe?g|gif|webp|avif|svg)(\?\S*)?)$/i;

/** Image src from non-bitmap clipboard items: <img src> in text/html, or an image URL / data URL in text/plain. */
async function _findClipboardImageSource(clipboardItems) {
	for (const item of clipboardItems) {
		if (item.types.includes('text/html')) {
			const html = await (await item.getType('text/html')).text();
			const src = new DOMParser().parseFromString(html, 'text/html').querySelector('img[src]')?.getAttribute('src');
			if (src && /^(data:image\/|https?:\/\/)/i.test(src)) return src;
		}
		if (item.types.includes('text/plain')) {
			const text = (await (await item.getType('text/plain')).text()).trim();
			if (IMAGE_URL_RE.test(text)) return text;
		}
	}
	return '';
}

_GLOBAL.resolveShareUrl = resolveShareUrl;
_GLOBAL.parseInboxItems = parseInboxItems;
_GLOBAL.dedupeInboxItems = dedupeInboxItems;
_GLOBAL.dedupeInboxLines = dedupeInboxLines;
_GLOBAL.prependInboxLine = prependInboxLine;
_GLOBAL.getRootHostname = getRootHostname;
_GLOBAL.getShareHostTag = getShareHostTag;

async function synchronize({notes, deletedNoteIds, isSilent, credentials, nostrPrivateKey, nostrRelays, gdriveStore, lastSync, gitCredentials, onProgress}) {
	try {
		// Load lazily-loaded providers that are enabled, and initialize Git.
		// A provider that fails here is left out of this sync, so it does not stop the others.
		const setupFailures = {};
		let isGitStale = false;
		if (gitCredentials?.repoUrl) {
			const setUpGit = async () => {
				await ensureGit();
				isGitStale = !!(await _GLOBAL.initGit(gitCredentials))?.pullFailed;
			};
			await setUpGit().catch(_markProviderFailed(setupFailures, 'git')).catch(() => {});
		}
		if (gdriveStore?.connected) await ensureGDrive().catch(_markProviderFailed(setupFailures, 'gdrive')).catch(() => {});

		// Nostr and IPFS scripts are switched off in index.html for now; without them these providers are not part of the sync
		if (typeof _GLOBAL.fetchAndDecryptEventsFromRelays !== 'function') nostrPrivateKey = null;
		const ipfsDisabled = credentials.disableIPFS === true || typeof _GLOBAL.listNotesInIPFS !== 'function';
		const ipfsCredentials = ipfsDisabled ? { ...credentials, useDirectIpfs: false, pinataJwt: null, pinataApiKey: null } : credentials;

		if (!credentials.secretAccessKey && !gitCredentials?.repoUrl && !gdriveStore?.connected && !ipfsCredentials.pinataJwt && !ipfsCredentials.pinataApiKey && !ipfsCredentials.useDirectIpfs) return {
			success: false,
			error: 'No sync provider configured (S3, Git, IPFS, or GDrive)',
		};

		const ready = _withoutFailedProviders({ credentials: ipfsCredentials, nostrPrivateKey, gitCredentials, gdriveStore }, setupFailures);

		// --- Step 0: Sync Deleted IDs ---
		const { finalIdArray: effectiveDeletedNoteIds, hasChanged: deletedListChanged, failedProviders: deletedListFailures } = await syncDeletedNoteIds({deletedNoteIds, ...ready});

		// --- Step 1: Get remote state FIRST ---
		// Fast S3-only path is handled by the caller for app-open priority.
		const { mergedNotes: remoteNoteMetadata, s3Ids, gitIds, nostrIds, gdriveIds, ipfsIds, s3Map, gitMap, nostrMap, gdriveMap, ipfsMap, listingSucceeded: allListed, failedProviders } = await listNotes({...ready, nostrRelays, lastSync, onProgress});
		const remoteMetaMap = new Map(remoteNoteMetadata.map(m => [m.id, m]));

		// A provider we could not read is not an empty provider: leave it out of this sync's uploads and deletes,
		// and do not delete local notes because they look missing remotely.
		Object.assign(failedProviders, setupFailures, deletedListFailures); // these only hold failures
		const listingSucceeded = allListed && !isGitStale && !Object.values(failedProviders).some(Boolean);
		const usable = _withoutFailedProviders(ready, failedProviders);

		// Signal list phase completion so the UI can mark providers synced progressively
		if (typeof onProgress === 'function') {
			await onProgress({ type: 'list-done', failedProviders });
		}

		// --- Step 2: Determine which notes to upload ---
		const isPartialSync = Array.isArray(notes);
		const localNotes = notes || await getNotesDB();

		// Shared Inbox: if the remote changed since our last merge, merge it in instead of overwriting it.
		const inboxSyncedAt = await getMetaDB(SHARED_INBOX_SYNCED_AT_KEY).catch(() => null);
		const _sameTime = (a, b) => !!a && !!b && new Date(a).getTime() === new Date(b).getTime();
		const isInboxRemoteChanged = (localNote, remoteMeta) => isSharedInboxNote(localNote) && !!remoteMeta?.updatedAt
			&& !_sameTime(remoteMeta.updatedAt, localNote.updatedAt)
			&& !_sameTime(remoteMeta.updatedAt, inboxSyncedAt);

		const notesToUpload = localNotes.filter(localNote => {
			// Don't upload notes that are slated for deletion.
			if (effectiveDeletedNoteIds.includes(localNote.id)) return false;

			const remoteMeta = remoteMetaMap.get(localNote.id);
			if (isInboxRemoteChanged(localNote, remoteMeta)) return false;
			const localDate = new Date(localNote.updatedAt);
			const remoteDate = remoteMeta ? new Date(remoteMeta.updatedAt) : null;

			// If any remote is strictly newer, don't push the local version yet.
			// We'll download the remote version later in this sync cycle.
			if (remoteDate && localDate < remoteDate) return false;

			// We upload if it's missing from ANY active sync provider OR if local is newer than ANY provider's version.
			// (Note: Since localDate >= remoteDate, and remoteDate is the newest remote, 
			// if localDate > remoteDate, it's newer than ALL remotes. 
			// if localDate == remoteDate, it might still be newer than SOME remotes if they are inconsistent).

			if (usable.gitCredentials?.repoUrl) {
				const gitMeta = gitMap.get(localNote.id);
				if (!gitMeta || localDate > new Date(gitMeta.updatedAt || gitMeta.createdAt)) return true;
			}
			if (usable.credentials.secretAccessKey) {
				const s3Meta = s3Map.get(localNote.id);
				if (!s3Meta || localDate > new Date(s3Meta.updatedAt)) return true;
			}
			if (usable.nostrPrivateKey) {
				const nostrMeta = nostrMap.get(localNote.id);
				if (!nostrMeta || localDate > new Date(nostrMeta.updatedAt || nostrMeta.createdAt)) return true;
			}
			if (usable.gdriveStore?.connected) {
				const gdriveMeta = gdriveMap.get(localNote.id);
				if (!gdriveMeta || localDate > new Date(gdriveMeta.updatedAt || gdriveMeta.createdAt)) return true;
			}
			if (_isIpfsConfigured(usable.credentials)) {
				const ipfsMeta = ipfsMap.get(localNote.id);
				if (!ipfsMeta || localDate > new Date(ipfsMeta.updatedAt)) return true;
			}

			return false;
		});

		// Remember which remote version the local inbox already contains. Recording it before the upload
		// finishes is safe: a failed upload just routes the next sync through the merge path.
		const localInbox = localNotes.find(isSharedInboxNote);
		const remoteInboxMeta = localInbox && remoteMetaMap.get(localInbox.id);
		if (localInbox && (notesToUpload.includes(localInbox) || _sameTime(remoteInboxMeta?.updatedAt, localInbox.updatedAt))) {
			await setMetaDB(SHARED_INBOX_SYNCED_AT_KEY, localInbox.updatedAt).catch(() => {});
		}

		// Separate IPFS and non-IPFS uploads to prevent UI blocking
		const ipfsNotesToUpload = notesToUpload.filter(note => {
			const localDate = new Date(note.updatedAt);
			const ipfsMeta = ipfsMap.get(note.id);
			return _isIpfsConfigured(usable.credentials) &&
				(!ipfsMeta || localDate > new Date(ipfsMeta.updatedAt));
		});
		
		const nonIpfsNotesToUpload = notesToUpload.filter(note => !ipfsNotesToUpload.includes(note));

		// Upload non-IPFS notes in parallel (they're fast)
		const nonIpfsUploadPromises = nonIpfsNotesToUpload.map(note => uploadNote({
			note, ...usable, nostrRelays,
			s3Map, gitMap, nostrMap, gdriveMap, ipfsMap, failedProviders
		}));
		
		// Upload IPFS notes sequentially with yields to prevent UI blocking
		const uploadResults = [];
		
		// Run non-IPFS uploads first
		if (nonIpfsUploadPromises.length > 0) {
			const nonIpfsResults = await Promise.allSettled(nonIpfsUploadPromises);
			uploadResults.push(...nonIpfsResults);
		}
		
		// Yield before IPFS uploads
		if (ipfsNotesToUpload.length > 0) {
			await new Promise(resolve => setTimeout(resolve, 0));
			
			for (const note of ipfsNotesToUpload) {
				try {
					await uploadNote({
						note, ...usable, nostrRelays,
						s3Map, gitMap, nostrMap, gdriveMap, ipfsMap, failedProviders
					});
					uploadResults.push({ status: 'fulfilled' });
				} catch (err) {
					uploadResults.push({ status: 'rejected', reason: err });
					console.error('IPFS upload error for note:', note.id, err);
				}
				// Yield between each IPFS upload
				await new Promise(resolve => setTimeout(resolve, 0));
			}
		}

		// Signal upload completion so the UI can mark notes synced progressively
		if (typeof onProgress === 'function') {
			await onProgress({ type: 'uploaded', uploadedNoteIds: notesToUpload.map(n => n.id), failedProviders });
		}

		// --- Step 3: Determine which notes to delete from Remotes ---
		let s3DeletePromise = Promise.resolve();
		const hasS3 = !!usable.credentials.secretAccessKey;
		// Only touch notes a provider still lists; the queue keeps ids long after their notes are gone
		const s3NotesOrIds = effectiveDeletedNoteIds.filter(id => s3Map.has(id)).map(id => s3Map.get(id));
		if (hasS3 && s3NotesOrIds.length > 0) {
			if (typeof _GLOBAL.deleteNotesFromS3Bulk === 'function') {
				s3DeletePromise = _GLOBAL.deleteNotesFromS3Bulk(s3NotesOrIds, usable.credentials).catch(_markProviderFailed(failedProviders, 's3'));
			}
		}

		const noteIdsToDelete = effectiveDeletedNoteIds.filter(id => remoteMetaMap.has(id));
		const deletePromises = noteIdsToDelete.map(noteId => {
			// Each provider gets its own metadata: a Drive file id or S3 path does not locate the note in Git
			const notListed = { s3: true, gdrive: !gdriveMap.has(noteId), git: !gitMap.has(noteId), nostr: !nostrMap.has(noteId), ipfs: !ipfsMap.has(noteId) };
			return deleteNoteFromRemotes({
				noteId, ..._withoutFailedProviders(usable, notListed), nostrRelays, remoteMeta: gdriveMap.get(noteId), gitPath: gitMap.get(noteId)?.path,
				skipS3: true, failedProviders
			});
		});

		// --- Step 4: Execute deletes (deletes are fast, run in parallel) ---
		const deleteResults = await Promise.allSettled([...deletePromises, s3DeletePromise]);
		
		const s3BulkDeleteSucceeded = !hasS3 || (deleteResults[deleteResults.length - 1]?.status === 'fulfilled');

		let successfulUploadedCount = 0;
		const successfulDeletedIds = [];
		
		// Count successful uploads (first uploadResults.length items)
		for (let i = 0; i < uploadResults.length; i++) {
			if (uploadResults[i].status === 'fulfilled') {
				successfulUploadedCount++;
			}
		}
		
		// Count successful deletes (remaining items are deletes)
		for (let i = 0; i < deletePromises.length; i++) {
			const deleteResult = deleteResults[i];
			if (deleteResult.status === 'fulfilled' && s3BulkDeleteSucceeded) {
				successfulDeletedIds.push(noteIdsToDelete[i]);
			}
		}
		
		const successfulDeletedCount = successfulDeletedIds.length;
		
		// Finish Git Sync (Commit and Push) if configured
		if (usable.gitCredentials?.repoUrl) {
			if (typeof _GLOBAL.finishGitSync === 'function') {
				// This will check for staged changes, commit if necessary, and push
				await _GLOBAL.finishGitSync(usable.gitCredentials).catch(_markProviderFailed(failedProviders, 'git')).catch(() => {});
			}
		}


		// --- Step 5: Determine which notes to download or delete locally ---
		const notesToDownload = [];
		const notesToDeleteLocally = [];
		const allLocalNotesMap = new Map(localNotes.map(n => [n.id, n]));

		// Find notes updated remotely
		for (const remoteMeta of remoteNoteMetadata) {
			if (isPartialSync && !allLocalNotesMap.has(remoteMeta.id)) continue;

			const localNote = allLocalNotesMap.get(remoteMeta.id);
			if (!localNote) {
				// Note exists on remote but not local, and isn't in the local delete list. Download it.
				if (!effectiveDeletedNoteIds.includes(remoteMeta.id)) {
					notesToDownload.push(remoteMeta);
				}
			} else {
				// Note exists on both. Download if remote is newer.
				const remoteDate = new Date(remoteMeta.updatedAt);
				const localDate = new Date(localNote.updatedAt);
				if (remoteDate > localDate || isInboxRemoteChanged(localNote, remoteMeta)) {
					notesToDownload.push(remoteMeta);
				}
			}
		}

		// Find notes deleted remotely
		const remoteNoteIds = new Set(remoteNoteMetadata.map(m => m.id));
		
		if (!isPartialSync) {
			const locallyDeletedNoteIds = new Set(effectiveDeletedNoteIds);
			const uploadedNoteIds = new Set(notesToUpload.map(n => n.id));

			// Create a set of all local note IDs for easier checking
			const localNoteIds = new Set(allLocalNotesMap.keys());

			// Identify notes that should be deleted locally:
			const idsToDeleteLocally = [...localNoteIds].filter(noteId => {
				// 1. If it's in our known deleted list (synced via deleted-notes.json), it must go.
				if (locallyDeletedNoteIds.has(noteId)) return true;

				// 2. If it's gone from ALL remotes AND we successfully listed all remotes AND it's not a new local note.
				if (listingSucceeded && !remoteNoteIds.has(noteId) && !uploadedNoteIds.has(noteId)) {
					return true;
				}

				return false;
			});

			notesToDeleteLocally.push(...idsToDeleteLocally);
		}

		// Download notes - process IPFS separately to prevent UI blocking
		const downloadResults = [];
		
		// Group downloads by source
		const ipfsDownloads = [];
		const otherDownloads = [];
		
		for (const remoteMeta of notesToDownload) {
			if (remoteMeta.source === 'ipfs') {
				ipfsDownloads.push(remoteMeta);
			} else {
				otherDownloads.push(remoteMeta);
			}
		}
		
		// Run non-IPFS downloads in parallel
		const otherDownloadPromises = otherDownloads.map(remoteMeta => {
			if (remoteMeta.source === 'git' || remoteMeta.source === 'nostr') {
				return Promise.resolve(remoteMeta);
			} else if (remoteMeta.source === 'gdrive') {
				return promiseTimeout(_GLOBAL.downloadNoteFromGDrive(remoteMeta.fileId, remoteMeta.id), 30000);
			} else {
				return promiseTimeout(_GLOBAL.downloadNoteFromS3(remoteMeta, credentials), 30000);
			}
		});
		
		const otherResults = await Promise.allSettled(otherDownloadPromises);
		otherResults.forEach((result, idx) => {
			if (result.status === 'fulfilled' && result.value) {
				downloadResults.push({ status: 'fulfilled', value: result.value });
			} else {
				// NoSuchKey means the note was deleted after the listing, which is not a failure
				if (result.status === 'rejected' && result.reason?.code !== 'NoSuchKey') failedProviders[otherDownloads[idx].source || 's3'] = true;
				downloadResults.push({ status: 'rejected', reason: result.reason || new Error('Download failed') });
			}
		});
		
		// Yield to UI before IPFS downloads
		if (ipfsDownloads.length > 0) {
			await new Promise(resolve => setTimeout(resolve, 0));
			
			// Run IPFS downloads sequentially with yields between each
			for (const remoteMeta of ipfsDownloads) {
				try {
					const result = await promiseTimeout(_GLOBAL.downloadNoteFromIPFS?.(remoteMeta, ipfsCredentials), 30000);
					downloadResults.push({ status: 'fulfilled', value: result });
				} catch (err) {
					failedProviders.ipfs = true;
					downloadResults.push({ status: 'rejected', reason: err });
					console.log('Sync IPFS download error:', remoteMeta.id, err.message);
				}
				// Yield between each IPFS download
				await new Promise(resolve => setTimeout(resolve, 0));
			}
		}

		const updatedNotes = [];
		downloadResults.forEach((result, idx) => {
			if (result.status === 'fulfilled' && result.value) {
				updatedNotes.push(result.value);
			} else if (result.status === 'rejected') {
				console.log('Sync download error:', notesToDownload[idx].id, result.reason.message);
				// If a note was listed in metadata but fails to download with NoSuchKey,
				// it means it was deleted between the list and get operations.
				// We should treat it as a remote deletion.
				if (result.reason && result.reason.code === 'NoSuchKey') {
					notesToDeleteLocally.push(notesToDownload[idx].id);
				}
			}
		});

		// Merge the Shared Inbox instead of letting the remote copy replace local items.
		for (const [index, remoteNote] of updatedNotes.entries()) {
			const localNote = allLocalNotesMap.get(remoteNote.id);
			if (!isSharedInboxNote(localNote) || !isSharedInboxNote(remoteNote)) continue;

			// Git/Nostr return the listing object itself, so read the remote timestamp before changing anything.
			const remoteUpdatedAt = remoteMetaMap.get(remoteNote.id)?.updatedAt || remoteNote.updatedAt;
			const mergedContent = mergeSharedInboxContent(localNote.content, remoteNote.content);
			if (mergedContent !== localNote.content || mergedContent !== remoteNote.content) {
				// Newer than both sides, so the next sync uploads the merged inbox.
				const mergedAt = Math.max(Date.now(), new Date(localNote.updatedAt).getTime() + 1, new Date(remoteUpdatedAt).getTime() + 1);
				updatedNotes[index] = { ...remoteNote, content: mergedContent, updatedAt: new Date(mergedAt).toISOString() };
			}
			await setMetaDB(SHARED_INBOX_SYNCED_AT_KEY, remoteUpdatedAt).catch(() => {});
		}

		// Signal download completion so the UI can mark notes synced progressively
		if (typeof onProgress === 'function') {
			await onProgress({ type: 'downloaded', downloadedNoteIds: updatedNotes.map(n => n.id), failedProviders });
		}

		return {
			success: true,
			uploadedCount: successfulUploadedCount,
			deletedCount: successfulDeletedCount,
			successfulDeletedIds, // downloaded notes
			updatedNotes, // downloaded notes
			notesToDeleteLocally,
			finalRemoteIds: Array.from(remoteNoteIds),
			effectiveDeletedNoteIds,
			failedProviders
		};
	} catch (error) {
		console.error('synchronize error:', error);
		return { success: false, error: error.message };
	}
}

/** The connected providers that can store images, S3 first. */
const _getImageStores = (credentials, gdriveStore) => [
	credentials.secretAccessKey && {
		name: 's3',
		list: () => listImagesInS3(credentials),
		upload: (image) => uploadImageToS3(image, credentials),
		download: ({ id }) => downloadImageFromS3(id, credentials),
	},
	gdriveStore?.connected && {
		name: 'gdrive',
		list: () => _GLOBAL.listImagesInGDrive(),
		upload: (image) => _GLOBAL.uploadImageToGDrive(image),
		download: ({ fileId }) => _GLOBAL.downloadImageFromGDrive(fileId),
	},
].filter(Boolean);

async function synchronizeImages({encryptedSettings, userId, nostrPrivateKey, nostrRelays, gdriveStore}) {
	try {
		let credentials = await decryptSettings(encryptedSettings, userId);
		if (!credentials) {
			throw new Error('Failed to decrypt credentials.');
		}

		// 1. Upload local images that a provider does not have. Compare with the provider's list and not with the synced flag:
		// older versions also set that flag when nothing was uploaded.
		const connectedStores = _getImageStores(credentials, gdriveStore);
		const listErrors = [];
		await Promise.all(connectedStores.map(async (store) => {
			try {
				store.images = new Map((await promiseTimeout(store.list())).map(meta => [meta.id, meta]));
			} catch (listError) {
				console.error(`Failed to list images in ${store.name}:`, listError);
				listErrors.push(listError.message);
			}
		}));
		const stores = connectedStores.filter(store => store.images); // a list that failed is not an empty list

		let uploadedImageCount = 0;
		let failedImageCount = 0;
		let localImages = await performDBOperation(IMAGE_STORE, 'readonly', 'getAll');
		for (let image of localImages) {
			const storedIn = new Set(image.storedIn);
			let isUploaded = false;
			let isFailed = false;
			for (const store of stores) {
				try {
					if (!store.images.has(image.id)) {
						await store.upload(image);
						store.images.set(image.id, { id: image.id, source: store.name });
						isUploaded = true;
					}
					storedIn.add(store.name);
				} catch (uploadError) {
					storedIn.delete(store.name);
					isFailed = true;
					console.error(`Failed to upload image ${image.id} to ${store.name}:`, uploadError);
				}
			}
			if (isUploaded) uploadedImageCount++;
			if (isFailed) failedImageCount++;
			if ([...storedIn].join() !== (image.storedIn || []).join() || !!image.synced !== storedIn.size > 0) {
				await updateImageDB({ ...image, storedIn: [...storedIn], synced: storedIn.size > 0 });
			}
		}

		// 2. Determine all referenced image IDs from all notes
		let allNotes = await getNotesDB();
		let imageIdRegex = /\/images\/([\w-]+)/g;
		let referencedImageIds = new Set();
		for (let note of allNotes) {
			let match;
			while ((match = imageIdRegex.exec(note.content)) !== null) {
				referencedImageIds.add(match[1]);
			}
		}

		// The text of encrypted notes cannot be searched, so also fetch the images that might belong to them.
		// Not the ones in S3: the service worker gets those when a note shows them.
		const s3Images = stores.find(store => store.name === 's3')?.images || new Map();
		const gdriveImages = stores.find(store => store.name === 'gdrive')?.images || new Map();
		const possibleImageIds = allNotes.some(note => note.isEncrypted) ? [...gdriveImages.keys()].filter(id => !s3Images.has(id)) : [];

		// 3. Download missing images
		let downloadedImageCount = 0;
		for (let imageId of new Set([...referencedImageIds, ...possibleImageIds])) {
			const store = stores.find(store => store.images.has(imageId));
			if (!store || await getImageDB(imageId)) continue;
			console.log(`Image ${imageId} not found locally, downloading...`);
			try {
				let imageBlob = await store.download(store.images.get(imageId));
				if (imageBlob) {
					await addImageDB({ id: imageId, blob: imageBlob, synced: true, storedIn: [store.name] });
					downloadedImageCount++;
				}
			} catch (downloadError) {
				failedImageCount++;
				console.error(`Failed to download image ${imageId}:`, downloadError);
			}
		}

		// 4. Garbage Collect Orphaned Images
		let deletedOrphanCount = 0;

		// GC Local (IndexedDB)
		let allLocalImages = await performDBOperation(IMAGE_STORE, 'readonly', 'getAll');
		// Only remove images that S3 also has, because the service worker can get those back when a note shows them (it cannot
		// use Drive). An image can look unused while it is not: in an encrypted note, or in a deleted note restored with undo.
		let localOrphanIds = allLocalImages
			.filter(img => !referencedImageIds.has(img.id) && s3Images.has(img.id))
			.map(img => img.id);
		// Failed uploads are counted in failedImageCount, so this is only for when no provider can store images
		let localOnlyImageCount = connectedStores.length ? 0 : allLocalImages.filter(img => referencedImageIds.has(img.id) && !img.storedIn?.length).length;

		for (let orphanId of localOrphanIds) {
			await deleteImageDB(orphanId);
			deletedOrphanCount++;
		}

		// GC Remote (S3/Nostr)
		let remoteOrphanIds = stores.flatMap(store => [...store.images.keys()]).filter(id => !referencedImageIds.has(id));

		remoteOrphanIds = []; // Temporary disable clean orphan images
		for (let imageId of remoteOrphanIds) {
			try {
				await deleteImageFromRemotes({imageId, credentials, nostrPrivateKey, nostrRelays});
				// We count this even if only one of the remotes succeeds.
				// To avoid double counting with local, we only increment if it wasn't a local orphan.
				if (!localOrphanIds.includes(imageId)) {
					deletedOrphanCount++;
				}
			} catch (err) {
				console.error(`Failed to delete remote orphan image ${imageId}:`, err);
			}
		}

		if (listErrors.length) return { success: false, error: listErrors.join(' ') };
		return { success: true, uploadedImageCount, downloadedImageCount, deletedOrphanCount, failedImageCount, localOnlyImageCount };
	} catch (error) {
		console.error('synchronizeImages error:', error);
		return { success: false, error: error.message };
	}
}

async function uploadNote({note, credentials, nostrPrivateKey, nostrRelays, gitCredentials, gdriveStore, s3Map, gitMap, nostrMap, gdriveMap, ipfsMap, failedProviders}) {
	const localDate = new Date(note.updatedAt);

	const shouldUploadToS3 = credentials.secretAccessKey && (!s3Map.has(note.id) || localDate > new Date(s3Map.get(note.id).updatedAt));
	const shouldUploadToNostr = nostrPrivateKey && (!nostrMap.has(note.id) || localDate > new Date(nostrMap.get(note.id).updatedAt || nostrMap.get(note.id).createdAt));
	const shouldUploadToGit = gitCredentials?.repoUrl && typeof _GLOBAL.uploadNoteToGit === 'function' && (!gitMap.has(note.id) || localDate > new Date(gitMap.get(note.id).updatedAt || gitMap.get(note.id).createdAt));
	const shouldUploadToGDrive = gdriveStore?.connected && typeof _GLOBAL.uploadNoteToGoogleDrive === 'function' && (!gdriveMap.has(note.id) || localDate > new Date(gdriveMap.get(note.id).updatedAt || gdriveMap.get(note.id).createdAt));
	const shouldUploadToIPFS = (credentials.useDirectIpfs || credentials.pinataJwt || credentials.pinataApiKey) && typeof _GLOBAL.uploadNoteToIPFS === 'function' && (!ipfsMap.has(note.id) || localDate > new Date(ipfsMap.get(note.id).updatedAt));

	// Run non-IPFS operations in parallel (they're fast)
	const nonIpfsPromises = [
		shouldUploadToS3 ? uploadNoteToS3(note, credentials).catch(_markProviderFailed(failedProviders, 's3')) : null,
		shouldUploadToNostr ? _GLOBAL.publishNoteToRelays?.(nostrRelays.split(',').map(r => r.trim()), nostrPrivateKey, note)?.catch(_markProviderFailed(failedProviders, 'nostr')) : null,
		shouldUploadToGit ? _GLOBAL.uploadNoteToGit(note, gitCredentials).catch(_markProviderFailed(failedProviders, 'git')) : null,
		shouldUploadToGDrive ? _GLOBAL.uploadNoteToGoogleDrive(note, gdriveMap.get(note.id)).catch(_markProviderFailed(failedProviders, 'gdrive')) : null,
	].filter(x => x);

	// Run IPFS separately to avoid blocking with Helia operations
	if (shouldUploadToIPFS) {
		// Wait for other uploads to start first
		await Promise.allSettled(nonIpfsPromises);
		// Yield to UI before heavy IPFS operation
		await new Promise(resolve => setTimeout(resolve, 0));
		// Run IPFS with timeout
		await promiseTimeout(_GLOBAL.uploadNoteToIPFS(note, credentials), 30000).catch(_markProviderFailed(failedProviders, 'ipfs'));
	} else {
		await Promise.allSettled(nonIpfsPromises);
	}
}

// DEPRECATED: replaced by _getImageStores. Nostr image events never held the image data (a Blob turns into {} in JSON).
// /** Resolves to true when the image is stored in S3, the only provider that images can be downloaded from. */
// async function uploadImage({image, credentials, nostrPrivateKey, nostrRelays}) {
// 	const promises = [];
//
// 	if (credentials?.secretAccessKey) {
// 		promises.push(uploadImageToS3(image, credentials));
// 	}
//
// 	if (nostrPrivateKey && nostrRelays) {
// 		const relays = nostrRelays.split(',').map(r => r.trim());
// 		// a signed URL is not available with V2 of the SDK, so we'll just publish the record without the URL
// 		promises.push(_GLOBAL.publishImageToRelays?.(relays, nostrPrivateKey, image));
// 	}
//
// 	await Promise.all(promises);
// 	return !!credentials?.secretAccessKey;
// }

async function listNotes({credentials, nostrPrivateKey, nostrRelays, lastSync, gitCredentials, gdriveStore, onProgress}) {
	const s3NotesPromise = _GLOBAL.listNotesInS3(credentials, lastSync);

	let nostrNotesPromise;
	if (nostrPrivateKey && nostrRelays) {
		const relays = nostrRelays.split(',').map(r => r.trim());
		nostrNotesPromise = _GLOBAL.fetchAndDecryptEventsFromRelays?.(relays, nostrPrivateKey, lastSync);
	} else {
		nostrNotesPromise = Promise.resolve([]);
	}

	let gitNotesPromise;
	if (gitCredentials?.repoUrl && typeof _GLOBAL.listNotesInGit === 'function') {
		gitNotesPromise = _GLOBAL.listNotesInGit(gitCredentials);
	} else {
		gitNotesPromise = Promise.resolve([]);
	}

	let gdriveNotesPromise;
	if (gdriveStore?.connected && typeof _GLOBAL.listNotesInGDrive === 'function') {
		gdriveNotesPromise = _GLOBAL.listNotesInGDrive();
	} else {
		gdriveNotesPromise = Promise.resolve([]);
	}

	let ipfsNotesPromise;
	if ((credentials?.useDirectIpfs || credentials?.pinataJwt || credentials?.pinataApiKey) && typeof _GLOBAL.listNotesInIPFS === 'function') {
		ipfsNotesPromise = _GLOBAL.listNotesInIPFS(credentials);
	} else {
		ipfsNotesPromise = Promise.resolve([]);
	}

	// Fire per-provider progress as each list settles, so the UI can light icons progressively
	const nameAndNotif = (name, p) => p.then(
		(r) => { if (typeof onProgress === 'function') onProgress({ type: 'provider-listed', provider: name }); return r; },
		(e) => { if (typeof onProgress === 'function') onProgress({ type: 'provider-listed', provider: name, failed: true }); throw e; }
	);

	const [s3Res, nostrRes, gitRes, gdriveRes, ipfsRes] = await Promise.allSettled([
		promiseTimeout(nameAndNotif('s3', s3NotesPromise)),
		promiseTimeout(nameAndNotif('nostr', nostrNotesPromise)),
		promiseTimeout(nameAndNotif('git', gitNotesPromise)),
		promiseTimeout(nameAndNotif('gdrive', gdriveNotesPromise)),
		promiseTimeout(nameAndNotif('ipfs', ipfsNotesPromise))
	]);

	const s3Notes = s3Res.status === 'fulfilled' ? s3Res.value : [];
	const nostrNotes = nostrRes.status === 'fulfilled' ? nostrRes.value : [];
	const gitNotes = gitRes.status === 'fulfilled' ? gitRes.value : [];
	const gdriveNotes = gdriveRes.status === 'fulfilled' ? gdriveRes.value : [];
	const ipfsNotes = ipfsRes.status === 'fulfilled' ? ipfsRes.value : [];

	const mergedNotes = new Map();

	s3Notes.forEach(note => mergedNotes.set(note.id, note));

	ipfsNotes.forEach(note => {
		const existingNote = mergedNotes.get(note.id);
		const ipfsLastModified = new Date(note.updatedAt);

		if (!existingNote) {
			mergedNotes.set(note.id, note);
		} else {
			const existingLastModified = new Date(existingNote.updatedAt);
			if (ipfsLastModified > existingLastModified) {
				mergedNotes.set(note.id, note);
			}
		}
	});

	nostrNotes.forEach(note => {
		const existingNote = mergedNotes.get(note.id);
		const nostrLastModified = new Date(note.updatedAt || note.createdAt);

		if (!existingNote) {
			mergedNotes.set(note.id, { ...note, updatedAt: nostrLastModified, source: 'nostr' });
		} else {
			const s3LastModified = new Date(existingNote.updatedAt);
			if (nostrLastModified > s3LastModified) {
				mergedNotes.set(note.id, { ...note, updatedAt: nostrLastModified, source: 'nostr' });
			}
		}
	});

	gitNotes.forEach(note => {
		const existingNote = mergedNotes.get(note.id);
		const gitLastModified = new Date(note.updatedAt || note.createdAt);

		if (!existingNote) {
			mergedNotes.set(note.id, { ...note, updatedAt: gitLastModified, source: 'git' });
		} else {
			const existingLastModified = new Date(existingNote.updatedAt);
			if (gitLastModified > existingLastModified) {
				mergedNotes.set(note.id, { ...note, updatedAt: gitLastModified, source: 'git' });
			}
		}
	});

	gdriveNotes.forEach(note => {
		const existingNote = mergedNotes.get(note.id);
		const gdriveLastModified = new Date(note.updatedAt || note.createdAt);

		if (!existingNote) {
			mergedNotes.set(note.id, { ...note, updatedAt: gdriveLastModified, source: 'gdrive', fileId: note.fileId });
		} else {
			const existingLastModified = new Date(existingNote.updatedAt);
			if (gdriveLastModified > existingLastModified) {
				mergedNotes.set(note.id, { ...note, updatedAt: gdriveLastModified, source: 'gdrive', fileId: note.fileId });
			}
		}
	});

	const listingSucceeded = [s3Res, nostrRes, gitRes, gdriveRes, ipfsRes].every(r => r.status === 'fulfilled');
	const failedProviders = {
		s3: s3Res.status === 'rejected',
		nostr: nostrRes.status === 'rejected',
		git: gitRes.status === 'rejected',
		gdrive: gdriveRes.status === 'rejected',
		ipfs: ipfsRes.status === 'rejected'
	};


	return {
		mergedNotes: Array.from(mergedNotes.values()),
		s3Ids: new Set(s3Notes.map(n => n.id)),
		gitIds: new Set(gitNotes.map(n => n.id)),
		nostrIds: new Set(nostrNotes.map(n => n.id)),
		gdriveIds: new Set(gdriveNotes.map(n => n.id)),
		ipfsIds: new Set(ipfsNotes.map(n => n.id)),
		s3Map: new Map(s3Notes.map(n => [n.id, n])),
		gitMap: new Map(gitNotes.map(n => [n.id, n])),
		nostrMap: new Map(nostrNotes.map(n => [n.id, n])),
		gdriveMap: new Map(gdriveNotes.map(n => [n.id, n])),
		ipfsMap: new Map(ipfsNotes.map(n => [n.id, n])),
		listingSucceeded,
		failedProviders
	};
}

// DEPRECATED: replaced by _getImageStores
// async function listImages({credentials, nostrPrivateKey, nostrRelays}) {
// 	const s3ImagesPromise = listImagesInS3(credentials);
//
// 	let nostrImagesPromise;
// 	if (nostrPrivateKey && nostrRelays) {
// 		const relays = nostrRelays.split(',').map(r => r.trim());
// 		nostrImagesPromise = _GLOBAL.fetchAndDecryptEventsFromRelays?.(relays, nostrPrivateKey);
// 	} else {
// 		nostrImagesPromise = Promise.resolve([]);
// 	}
//
// 	const [s3Res, nostrRes] = await Promise.allSettled([
// 		promiseTimeout(s3ImagesPromise),
// 		promiseTimeout(nostrImagesPromise)
// 	]);
//
// 	// A list that failed is not an empty S3: stop, so images are not all uploaded again
// 	if (s3Res.status === 'rejected') throw s3Res.reason;
// 	const s3Images = s3Res.value;
// 	const nostrImageRecords = nostrRes.status === 'fulfilled' ? nostrRes.value : [];
//
// 	const mergedImages = new Map();
//
// 	s3Images.forEach(image => mergedImages.set(image.id, image));
//
// 	nostrImageRecords.forEach(imageRecord => {
// 		if (!imageRecord.id) return;
//
// 		const existingImage = mergedImages.get(imageRecord.id);
// 		const nostrLastModified = new Date(imageRecord.updatedAt || imageRecord.createdAt);
//
// 		if (!existingImage) {
// 			mergedImages.set(imageRecord.id, { ...imageRecord, lastModified: nostrLastModified, source: 'nostr' });
// 		} else {
// 			const s3LastModified = new Date(existingImage.lastModified);
// 			if (nostrLastModified > s3LastModified) {
// 				mergedImages.set(imageRecord.id, { ...imageRecord, lastModified: nostrLastModified, source: 'nostr' });
// 			}
// 		}
// 	});
//
// 	return Array.from(mergedImages.values());
// }

async function deleteNoteFromRemotes({noteId, credentials, nostrPrivateKey, nostrRelays, gdriveStore, gitCredentials, remoteMeta, gitPath, skipS3 = false, failedProviders}) {
	const promises = [];

	// Remote deletions
	if (gdriveStore?.connected && typeof _GLOBAL.deleteNoteFromGoogleDrive === 'function') {
		promises.push(_GLOBAL.deleteNoteFromGoogleDrive(noteId, remoteMeta).catch(_markProviderFailed(failedProviders, 'gdrive')));
	}

	if (credentials?.secretAccessKey && !skipS3) {
		promises.push(_GLOBAL.deleteNoteFromS3(remoteMeta || noteId, credentials).catch(_markProviderFailed(failedProviders, 's3')));
	}

	if ( nostrPrivateKey && nostrRelays ) {
		const relays = nostrRelays.split(',').map(r => r.trim());
		promises.push(_GLOBAL.publishNoteDeletionToRelays?.(relays, nostrPrivateKey, noteId).catch(_markProviderFailed(failedProviders, 'nostr')));
	}

	if (gitCredentials?.repoUrl && typeof _GLOBAL.deleteNoteFromGit === 'function') {
		promises.push(_GLOBAL.deleteNoteFromGit(gitPath || remoteMeta?.path || noteId, gitCredentials).catch(_markProviderFailed(failedProviders, 'git')));
	}

	if ((credentials?.useDirectIpfs || credentials?.pinataJwt || credentials?.pinataApiKey) && typeof _GLOBAL.deleteNoteFromIPFS === 'function') {
		promises.push(_GLOBAL.deleteNoteFromIPFS(noteId, credentials).catch(_markProviderFailed(failedProviders, 'ipfs')));
	}

	await Promise.all(promises);
}

async function deleteImageFromRemotes({imageId, credentials, nostrPrivateKey, nostrRelays}) {
	const promises = [];

	if (credentials?.secretAccessKey) {
		// Assuming a deleteImageFromS3 function exists or will be created in s3.js
		promises.push(deleteImageFromS3(imageId, credentials));
	}

	if (nostrPrivateKey && nostrRelays) {
		const relays = nostrRelays.split(',').map(r => r.trim());
		// Assuming a function to publish deletion events for images exists, similar to note deletion
		promises.push(_GLOBAL.publishImageDeletionToRelays?.(relays, nostrPrivateKey, imageId));
	}

	await Promise.allSettled(promises);
}

async function verifyGoogleJwt(token, clientId) {
	try {
		const base64Url = token.split('.')[1];
		const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
		const jsonPayload = decodeURIComponent(atob(base64).split('').map(function(c) {
			return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
		}).join(''));

		const decoded = JSON.parse(jsonPayload);

		// Basic check: ensure client ID matches (audience claim 'aud')
		if (decoded.aud !== clientId) {
			throw new Error('Invalid client ID in JWT.');
		}

		return decoded;
	} catch (error) {
		console.error('Error verifying JWT:', error);
		throw new Error('JWT verification failed: ' + error.message);
	}
}

function removeTrackingParams(url) {
	const trackingParams = [
		'utm_source',
		'utm_medium',
		'utm_campaign',
		'utm_term',
		'utm_content',
		'fbclid',
		'gclid',
		'msclkid',
		'mc_cid',
		'mc_eid',
	];

	try {
		const urlObject = new URL(url);
		let hasChanged = false;

		trackingParams.forEach(param => {
			if (urlObject.searchParams.has(param)) {
				urlObject.searchParams.delete(param);
				hasChanged = true;
			}
		});

		return hasChanged ? urlObject.toString() : url;
	} catch (error) {
		console.error('Invalid URL:', error);
		return url;
	}
}

function generateUniqueId(title) {
	return [
		title?.toLowerCase()?.replace(/[^a-z0-9\s]/g,'')?.replace(/\s/g, '-')?.slice(0, 80) || '',
		'-',
		Date.now().toString(36).substr(4),
		Math.random().toString(36).substring(2, 6),
	].join('').trim().replace(/$-/, '');
}

// One shared formatter: toLocaleString(options) builds a new Intl formatter per call (slow across 100 note cards).
const NOTE_DATE_FORMAT = new Intl.DateTimeFormat(undefined, {
	hour12: false,
	year: 'numeric',
	month: 'short',
	day: '2-digit',
	hour: '2-digit',
	minute: '2-digit',
});

const easyMDEqueryPreviewCheckbox = '.EasyMDEContainer .editor-preview input';

const PREVIEW_DEBOUNCE_THRESHOLD = 5000; // Note chars above which the side-by-side preview is debounced
const PREVIEW_DEBOUNCE_MS = 300; // Typing pause before a long side-by-side preview re-renders
const EDITOR_LONG_NOTE_THRESHOLD = 50000; // Note chars above which editor perf options are reduced
const WORD_COUNT_DEBOUNCE_MS = 500; // Typing pause before the editor status bar recounts words
const WORD_REGEX = /[a-zA-Z0-9_\u00A0-\u02AF\u0300-\u036F\u0392-\u03c9\u0410-\u04F9\u1E00-\u1EFF]+|[\u4E00-\u9FFF\u3400-\u4dbf\uf900-\ufaff\u3040-\u309f\uac00-\ud7af]+/g; // EasyMDE's pattern plus combining marks and Vietnamese letters

// Like EasyMDE's own counter, each CJK character counts as one word
const countWords = (text) => (text.match(WORD_REGEX) || [])
	.reduce((total, word) => total + (word.charCodeAt(0) >= 0x4E00 ? word.length : 1), 0);

// Same pattern EasyMDE uses to find external links
const EXTERNAL_ANCHOR_REGEX = /(<a.*?https?:\/\/.*?[^a]>)+?/g;
const addBlankTargetToLinks = (html) => html.replace(EXTERNAL_ANCHOR_REGEX,
	(anchor) => anchor.includes('target=') ? anchor : anchor.replace(/>$/, ' target="_blank">'));

function easyMDEreplaceNth(haystack, searchRegex, replace, index){
	console.log('easyMDEreplaceNth', haystack.length, searchRegex, replace, index)
	let occurrence = 0;
	return haystack.replace(searchRegex, (match) => {
		console.log('replaceNth.match', match);
		occurrence++;
		if (occurrence === index) {
			return replace;
		}
		return match;
	});
};

function easyMDEcheckboxChange(event) {
	const elements = [...document.querySelectorAll(easyMDEqueryPreviewCheckbox)];
	const index = elements.findIndex(n => n === event.currentTarget);

	if (index < 0) return console.log('easyMDEcheckboxChange index not found', index);

	let markdown = _GLOBAL.easyMDEInstance.codemirror.getValue();

	if (event.target.checked) {
		markdown = easyMDEreplaceNth(markdown, /\- \[[x|\s]\]/gmi, "- [x]", index + 1);
	} else {
		markdown = easyMDEreplaceNth(markdown, /\- \[[x|\s]\]/gmi, "- [ ]", index + 1);
	}

	_GLOBAL.easyMDEInstance.codemirror.setValue(markdown);
}

// --- WebAuthn Biometric Helpers ---

async function registerBiometric() {
	if (!window.PublicKeyCredential) throw new Error('Biometric authentication not supported');

	const challenge = CRYPTO.getRandomValues(new Uint8Array(32));
	const userId = CRYPTO.getRandomValues(new Uint8Array(16));

	const options = {
		publicKey: {
			challenge,
			rp: { name: 'FeatherNote' },
			user: {
				id: userId,
				name: 'user@feathernote.app',
				displayName: 'FeatherNote User',
			},
			pubKeyCredParams: [{ alg: -7, type: 'public-key' }, { alg: -257, type: 'public-key' }],
			authenticatorSelection: {
				authenticatorAttachment: 'platform',
				userVerification: 'required',
			},
			timeout: 60000,
		},
	};

	const credential = await navigator.credentials.create(options);
	if (!credential) throw new Error('Biometric registration failed');

	// Save the credential ID to persist the "lock"
	const credentialId = bufferToBase64(credential.rawId);
	await setMetaDB('biometric_credential_id', credentialId);
	return true;
}

async function authenticateBiometric() {
	if (!window.PublicKeyCredential) throw new Error('Biometric authentication not supported');

	const credentialIdB64 = await getMetaDB('biometric_credential_id');
	if (!credentialIdB64) throw new Error('No biometric credential registered');

	const credentialId = base64ToBuffer(credentialIdB64);
	const challenge = CRYPTO.getRandomValues(new Uint8Array(32));

	const options = {
		publicKey: {
			challenge,
			allowCredentials: [{
				id: credentialId,
				type: 'public-key',
			}],
			userVerification: 'required',
			timeout: 60000,
		},
	};

	const assertion = await navigator.credentials.get(options);
	return !!assertion;
}

// --- Universal Text Encryption Helpers ---

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

async function deriveKey(password, salt) {
	const passwordBytes = textEncoder.encode(password);
	const baseKey = await crypto.subtle.importKey(
		'raw', passwordBytes, 'PBKDF2', false, ['deriveKey']
	);
	return crypto.subtle.deriveKey(
		{ name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
		baseKey,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt']
	);
}

async function encrypt(plaintext, password) {
	const salt = crypto.getRandomValues(new Uint8Array(16)); // 16 bytes salt
	const iv = crypto.getRandomValues(new Uint8Array(12));   // 12 bytes IV for GCM
	
	const key = await deriveKey(password, salt);
	const plaintextBytes = textEncoder.encode(plaintext);
	
	const ciphertextBuffer = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv }, key, plaintextBytes
	);
	const ciphertextBytes = new Uint8Array(ciphertextBuffer);

	// Combine everything into a single byte array for easy transport
	const combinedBytes = new Uint8Array(salt.length + iv.length + ciphertextBytes.length);
	combinedBytes.set(salt, 0);
	combinedBytes.set(iv, salt.length);
	combinedBytes.set(ciphertextBytes, salt.length + iv.length);

	// Convert binary to a clean, transferable string (stack-safe for large notes)
	let binary = '';
	const len = combinedBytes.byteLength;
	for (let i = 0; i < len; i++) {
		binary += String.fromCharCode(combinedBytes[i]);
	}
	return btoa(binary);
}

async function decrypt(combinedBase64, password) {
	const binString = atob(combinedBase64);
	const len = binString.length;
	const combinedBytes = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		combinedBytes[i] = binString.charCodeAt(i);
	}

	// Slice out the structural components exactly as they were packed
	const salt = combinedBytes.slice(0, 16);
	const iv = combinedBytes.slice(16, 28);
	const ciphertextBytes = combinedBytes.slice(28);

	const key = await deriveKey(password, salt);
	
	const decryptedBuffer = await crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv }, key, ciphertextBytes
	);
	
	return textDecoder.decode(decryptedBuffer);
}

_GLOBAL.encrypt = encrypt;
_GLOBAL.decrypt = decrypt;
