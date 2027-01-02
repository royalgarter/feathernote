// Last rendered notes page, kept outside Alpine's reactivity: while the editor is open the hidden list
// reads this snapshot, so autosaves and syncs don't re-filter and re-render it in the background.
const NOTE_PROVIDER_ORDER = ['s3', 'gdrive', 'git', 'ipfs', 'nostr'];
const NOTES_LIST_SNAPSHOT = { page: [], totalPages: 0 };
// Memo for filteredNotes: the getter runs several times per render, and a fuzzy search over every note is the costly part.
const FILTER_MEMO = { key: null, result: [] };
const SEARCH_DEBOUNCE_MS = 250;
const IS_ANDROID = /Android/i.test(navigator.userAgent);
const TAG_HASH_PREFIX = '#tag=';
const BODY_WIDTH_OPTIONS = [{ value: 'full', label: 'Full' }, { value: '6xl', label: '6xl' }, { value: '2xl', label: '2xl' }];
const BODY_WIDTH_CLASSES = { full: 'max-w-full', '6xl': 'md:max-w-6xl', '2xl': 'md:max-w-2xl' }; // caps apply on desktop only
const ALL_TAGS_MEMO = { notes: null, length: -1, result: [] };
let _searchDebounceTimer = null;
let _wordCountTimer = null;
let _previewTimer = null;
let _previewText = null; // Markdown currently shown in the preview pane

// EasyMDE's built-in "words" item recounts the whole note on every editor update; count once typing pauses instead.
const scheduleWordCount = (el) => {
	clearTimeout(_wordCountTimer);
	_wordCountTimer = setTimeout(() => {
		if (!el.isConnected || !window.easyMDEInstance) return;
		el.textContent = countWords(window.easyMDEInstance.value());
	}, WORD_COUNT_DEBOUNCE_MS);
};

document.addEventListener('alpine:init', () => { Alpine.data('mainApp', () => ({
	GOOGLE_CLIENT_ID: document.querySelector('head meta[name="GOOGLE_CLIENT_ID"]').content || '',

	get editorIdParts() {
		const id = this.noteEditorNoteId || '';
		const parts = id.split('-');
		if (id.length <= 30 || parts.length < 3) return { start: id, end: '' };
		return { start: parts[0] + '-…-', end: parts[parts.length - 1] };
	},

	// --- App Data ---
	toasts: [],
	toastIdCounter: 0,
	darkMode: true,
	appVersion: '',

	// --- Lock Data ---
	isLocked: false,
	biometricEnabled: false,

	// --- Sync Settings ---
	// syncSelection: 's3', // 's3', 'gdrive', 'nostr'
	gdriveStore: {
		connected: false,
		user: null,
	},

	// --- Git Settings ---
	gitRepoUrl: '',
	gitBranch: '',
	gitUsername: '',
	gitToken: '',
	gitCorsProxy: '',
	gitEmail: '',

	// --- GitHub Gist Settings ---
	githubGistToken: '',
	gistPublic: false,
	gistDescription: '',

	// --- Auth Data ---
	user: null,
	isGsiLoaded: false,

		// --- Note Manager Data ---
		notes: [],
		noteSyncStatus: {},
	searchTag: '',
	bodyWidth: BODY_WIDTH_OPTIONS.some(o => o.value === localStorage.getItem('feathernote-body-width')) ? localStorage.getItem('feathernote-body-width') : 'full',
	BODY_WIDTH_CLASSES,
	BODY_WIDTH_OPTIONS,
	tagsFolded: localStorage.getItem('feathernote-tags-folded') === 'true', // tag cloud: unfolded by default
	appliedQuery: '', // searchTag after debounce; the list filters on this
	isOffline: !navigator.onLine,
	suggestions: [], // New property
	loading: true,
	miniSearch: null,
	isSyncing: false,
	syncStatusMessage: '',
	isSaving: false,
	syncIntervalId: null,
	editingNoteId: null, // New state to track which note is being edited
	deletedNoteIds: [],
	deletedNotesStack: [], // For session-only undo
	lastSync: null,
	lastSyncHash: null,
	currentPage: 1,
	notesPerPage: 100,

	// --- Note Editor Data ---
	easyMDEIniting: false,
	isEditorLibLoaded: false, // hides the plain textarea when EasyMDE can replace it right away
	editorAutosaveIntervalId: null,
	liveSyncEnabled: localStorage.getItem('feathernote-live-sync') !== 'false',
	liveSyncIntervalId: null,
	liveSyncInFlight: false,
	noteEditorVisible: false,
	noteEditorNoteId: null,
	noteEditorTitle: '',
	noteEditorContent: '',
	noteEditorBaseContent: null,
	noteEditorTags: '',
	noteEditorReminder: '',
	noteEditorBodyEncoded: true,
	noteEditorIsEncrypted: false,
	currentNotePassword: null,
	_lastEditorLongMode: false,

	// --- Notification Data ---
	notificationsEnabled: false,
	notificationPermissionStatus: 'default',
	scheduledNotifications: {},

	get filteredNotes() {
		const query = this.appliedQuery.trim();
		if (!query) return this._pinSharedInbox(this.notes);
		// Replaced arrays and unshift change identity or length, so this key covers every notes mutation
		const key = [query, this.notes, this.notes.length, this.miniSearch?.documentCount];
		if (FILTER_MEMO.key && key.every((part, i) => part === FILTER_MEMO.key[i])) return FILTER_MEMO.result;
		FILTER_MEMO.key = key;
		return (FILTER_MEMO.result = this._pinSharedInbox(this._searchNotes()));
	},

	// Shared Inbox collects every share, so keep it first in the list.
	_pinSharedInbox(notes) {
		const inboxIndex = notes.findIndex(isSharedInboxNote);
		if (inboxIndex <= 0) return notes;
		return [notes[inboxIndex], ...notes.slice(0, inboxIndex), ...notes.slice(inboxIndex + 1)];
	},

	_searchNotes() {
		const query = this.appliedQuery.trim();
		if (!query) {
			return this.notes;
		}
		// "#tag" (one or more) is an exact tag filter; anything else is a fuzzy full-text search.
		if (TAG_QUERY_RE.test(query)) {
			const wantedTags = query.split(/\s+/).map(tag => tag.slice(1).toLowerCase());
			return this.notes.filter(note => {
				const noteTags = (note.tags || []).map(tag => String(tag).trim().toLowerCase());
				return wantedTags.every(tag => noteTags.includes(tag));
			});
		}
		// Use minisearch for filtering
		const searchResults = this.miniSearch ? this.miniSearch.search(query, {
			prefix: true, // Search for prefixes
			fuzzy: 0.2, // Allow some fuzziness
			combineWith: 'AND' // All terms must match
		}) : this.notes.filter(x => x.tags.includes(query) || x.title.includes(query));
		// minisearch returns an array of objects with 'id' and other stored fields.
		// We need to return the original note objects, so map them back.
		const resultIds = new Set(searchResults.map(result => result.id));
		return this.notes.filter(note => resultIds.has(note.id));
	},

	// Reads only editingNoteId while editing, so changes to notes don't re-run the list; closing the editor refreshes it once.
	get paginatedNotes() {
		if (this.editingNoteId !== null) return NOTES_LIST_SNAPSHOT.page;
		const start = (this.currentPage - 1) * this.notesPerPage;
		const end = start + this.notesPerPage;
		return (NOTES_LIST_SNAPSHOT.page = this.filteredNotes.slice(start, end));
	},

	get totalPages() {
		if (this.editingNoteId !== null) return NOTES_LIST_SNAPSHOT.totalPages;
		return (NOTES_LIST_SNAPSHOT.totalPages = Math.ceil(this.filteredNotes.length / this.notesPerPage));
	},

	// Tags in the current "#a #b" query; empty for free-text searches
	get activeTags() {
		const query = this.searchTag.trim();
		return TAG_QUERY_RE.test(query) ? query.split(/\s+/).map(tag => tag.slice(1).toLowerCase()) : [];
	},

	// Every tag with its note count, most used first. Recomputed only when the notes array changes.
	get allTags() {
		if (ALL_TAGS_MEMO.notes === this.notes && ALL_TAGS_MEMO.length === this.notes.length) return ALL_TAGS_MEMO.result;
		const counts = new Map();
		for (const note of this.notes) {
			for (const raw of new Set((note.tags || []).map(tag => String(tag).trim()).filter(Boolean))) {
				const tag = raw.toLowerCase();
				if (/[\s#]/.test(tag)) continue; // the "#tag" query syntax cannot express these
				counts.set(tag, { tag, label: raw, count: (counts.get(tag)?.count || 0) + 1 });
			}
		}
		Object.assign(ALL_TAGS_MEMO, { notes: this.notes, length: this.notes.length });
		return (ALL_TAGS_MEMO.result = [...counts.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)));
	},

	setBodyWidth(value) {
		this.bodyWidth = value;
		localStorage.setItem('feathernote-body-width', value);
	},
	toggleTagsFolded() {
		this.tagsFolded = !this.tagsFolded;
		localStorage.setItem('feathernote-tags-folded', this.tagsFolded);
	},

	isTagActive(tag) {
		return this.activeTags.includes(tag.toLowerCase());
	},

	// Tapping a tag adds it to the filter, tapping an active one removes it. Pushes a history entry so Back undoes it.
	toggleTag(tag) {
		const wanted = tag.toLowerCase();
		const tags = this.isTagActive(wanted) ? this.activeTags.filter(t => t !== wanted) : [...this.activeTags, wanted];
		this._applyTagFilter(tags);
		window.scrollTo({ top: 0 });
	},

	clearTags() {
		this._applyTagFilter([]);
	},

	_applyTagFilter(tags) {
		this.searchTag = tags.map(tag => '#' + tag).join(' ');
		window.location.hash = tags.length ? TAG_HASH_PREFIX + tags.map(encodeURIComponent).join(',') : '';
	},

	// Hash to restore after the editor closes: the tag filter if one is active
	_tagHash() {
		return this.activeTags.length ? TAG_HASH_PREFIX + this.activeTags.map(encodeURIComponent).join(',') : '';
	},

	// Back/forward or a pasted link: follow #tag=. Editor hashes and free-text searches are left alone.
	_syncTagsFromHash() {
		const hash = window.location.hash;
		if (hash.includes('_note') || hash === '#search') return;
		if (hash.startsWith(TAG_HASH_PREFIX)) {
			this.searchTag = hash.slice(TAG_HASH_PREFIX.length).split(',').filter(Boolean).map(tag => '#' + decodeURIComponent(tag)).join(' ');
		} else if (this.activeTags.length) {
			this.searchTag = '';
		}
	},

	nextPage() {
		if (this.currentPage < this.totalPages) {
			this.currentPage++;
		}
	},

	prevPage() {
		if (this.currentPage > 1) {
			this.currentPage--;
		}
	},

	goToPage(page) {
		this.currentPage = page;
	},

	get bookmarkletUrl() {
		const baseUrl = window.location.origin;
		const code = `javascript:(function(){var t=document.title,u=window.location.href,s=window.getSelection().toString();if(!s){var m=document.querySelector('meta[name="description"]');if(m)s=m.content}window.open("${baseUrl}/share?title="+encodeURIComponent(t)+"&url="+encodeURIComponent(u)+"&text="+encodeURIComponent(s),'_blank');})();`;
		return code;
	},


	// --- Biometric Lock Methods ---
	async toggleBiometric() {
		if (this.biometricEnabled) {
			this.biometricEnabled = false;
			localStorage.setItem('feathernote-biometric-enabled', 'false');
			this.isLocked = false;
			this.addToast('Biometric lock disabled', 'success');
		} else {
			try {
				const success = await registerBiometric();
				if (success) {
					this.biometricEnabled = true;
					localStorage.setItem('feathernote-biometric-enabled', 'true');
					this.addToast('Biometric lock enabled', 'success');
				}
			} catch (e) {
				console.error('Biometric registration failed:', e);
				this.addToast('Biometric registration failed: ' + e.message, 'error');
			}
		}
	},

	async unlockApp() {
		if (!this.biometricEnabled) {
			this.isLocked = false;
			return;
		}

		try {
			const success = await authenticateBiometric();
			if (success) {
				this.isLocked = false;
				this.addToast('App unlocked', 'success');
			}
		} catch (e) {
			console.error('Biometric authentication failed:', e);
			this.addToast('Biometric authentication failed: ' + e.message, 'error');
		}
	},

	// --- Main App Init ---
	init() {
		// One-time cleanup of copies the EasyMDE autosave left in localStorage (frees quota for the notes cache)
		Object.keys(localStorage).filter((key) => key.startsWith('smde_')).forEach((key) => localStorage.removeItem(key));

		// Expose ipfsRootCid to global scope for IPFS module
		window.ipfsRootCid = this.ipfsRootCid;

		// Set up global helper for IPFS root CID updates
		window.updateIpfsRootCid = async (newCid) => {
			if (!newCid || newCid === this.ipfsRootCid) return;
			console.log(`Updating IPFS Root CID to: ${newCid}`);
			this.ipfsRootCid = newCid;
			window.ipfsRootCid = newCid; // Also update global reference
			// Trigger a save to persist the new CID in encrypted settings
			await this.handleSave(true);
		};

		// Check hash early to prioritize editor loading
		if (window.location.hash === '#new_note') {
			this.createNewNote();
		} else if (window.location.hash.startsWith('#edit_note-')) {
			const noteId = window.location.hash.replace('#edit_note-', '');

			let options = Object.fromEntries(new URLSearchParams(location.search));

			if (noteId) this.editNote(noteId, options);
		} else if (window.location.hash.startsWith(TAG_HASH_PREFIX)) {
			this._syncTagsFromHash();
		} else if (window.location.hash === '#search') {
			this.$nextTick(() => document.getElementById('searchInput')?.focus());
		}

		// App Init
		if (location.href.includes('//localhost')) {
			document.querySelector('head title').innerHTML = '(local) FeatherNote';
		}

		this.darkMode = localStorage.getItem('feathernote-dark-mode') === 'true';
		this.$watch('darkMode', (value) => { localStorage.setItem('feathernote-dark-mode', value); });

		// this.syncSelection = localStorage.getItem('feathernote-sync-selection') || 's3';
		// this.$watch('syncSelection', (value) => { localStorage.setItem('feathernote-sync-selection', value); });

		this.nostrRelays = localStorage.getItem('feathernote-nostr-relays') || 'wss://relay.damus.io';

		this.$watch('liveSyncEnabled', (value) => { localStorage.setItem('feathernote-live-sync', value); });

		// --- Lightning-fast init: show cached UI immediately, load everything else in parallel ---

		// Version fetch (fire and forget, doesn't block UI)
		fetch('/api/version').then(res => res.json()).then(data => {
			this.appVersion = data.version;
		});

		// Notifications Init (synchronous, fast)
		this.initNotifications();

		// Biometric Lock Init (synchronous reads)
		this.biometricEnabled = localStorage.getItem('feathernote-biometric-enabled') === 'true';
		if (this.biometricEnabled) {
			this.isLocked = true;
			if (document.visibilityState === 'visible') {
				this.unlockApp();
			}
		}

		// Lock on visibility change (backgrounding)
		document.addEventListener('visibilitychange', () => {
			if (document.visibilityState === 'hidden' && this.biometricEnabled) {
				this.isLocked = true;
			} else if (document.visibilityState === 'visible' && this.biometricEnabled && this.isLocked) {
				this.unlockApp();
			}
		});

		// Auth Init (synchronous read)
		const storedUser = localStorage.getItem('feathernote-user');
		if (storedUser) {
			this.user = JSON.parse(storedUser);
		}

		// Note Manager Init (synchronous)
		const lastSync = localStorage.getItem('feathernote-lastSync');
		if (lastSync) this.lastSync = lastSync;

		const deletedNoteIds = localStorage.getItem('feathernote-deleted-note-ids');
		if (deletedNoteIds) {
			try { this.deletedNoteIds = JSON.parse(deletedNoteIds); } catch (e) { this.deletedNoteIds = []; }
		}

		// MiniSearch init (synchronous, cheap)
		// __v_skip keeps Alpine from wrapping the index in reactive proxies: through them, indexing 500 notes froze a phone for seconds
		this.miniSearch = window.MiniSearch ? Object.assign(new MiniSearch({
			fields: ['title', 'content', 'tags'],
			storeFields: ['id', 'title', 'content', 'createdAt', 'updatedAt', 'reminder', 'tags']
		}), { __v_skip: true }) : null;

		// Process shared content from URL params FIRST (before any async work) — fastest path
		this.processSharedContent();

		// Register Service Worker (async, non-blocking)
		if ('serviceWorker' in navigator) {
			navigator.serviceWorker.register('/serviceworker.js')
				.then(async registration => {
					console.log('Service Worker registered with scope:', registration.scope);
					if ('periodicSync' in registration) {
						try {
							const status = await navigator.permissions.query({ name: 'periodic-background-sync' });
							if (status.state === 'granted') {
								await registration.periodicSync.register('sync-notes', { minInterval: 12 * 60 * 60 * 1000 });
								console.log('Periodic Sync registered');
							}
						} catch (e) {
							console.log('Periodic Sync could not be registered:', e);
						}
					}
				})
				.catch(error => console.error('Service Worker registration failed:', error));
		}

		// Google scripts (deferred, non-blocking — injected in parallel with data loading)
		this.loadGoogleIdentity();
		// DEPRECATED: gapi now loads with gdrive.js via ensureGDrive()
		// if (!document.querySelector('script[src="https://apis.google.com/js/api.js"]')) { ... }
		// Restore a saved Google Drive session; first-time users load it from the Connect button
		if (localStorage.getItem('gdrive_access_token')) ensureGDrive().catch((e) => console.warn('Google Drive load failed:', e));

		// --- Parallel data loading: cache + settings + notes all in parallel ---
		const loadPromises = [];

		// 1. Load notes cache immediately (sync from localStorage, fast)
		loadPromises.push(this.loadNotesFromCacheAndFetch());

		// 2. Load settings in parallel
		loadPromises.push(this.loadSettingsFromStorage().then(() => {
			if (this.useDirectIpfs && typeof window.ensureIndexFile === 'function') {
				window.ensureIndexFile().catch(err => console.error('IPFS index init failed:', err));
			}
			if (typeof this.runFastS3StartupSync === 'function') {
				this.runFastS3StartupSync();
			}
		}));

		// 3. Listen for SW share notifications (so PWA shares update the UI live)
		this.listenForShareNotifications();

		// Wait for both to start, but don't block the UI on completion
		Promise.all(loadPromises).catch(err => console.warn('Parallel init error:', err));

		// Kick off the first full sync as soon as the browser is idle (faster than fixed 3s delay),
		// with a fallback so it can't be starved. Guarded so the periodic interval doesn't double-fire.
		let _startupSyncRan = false;
		const runStartupSync = () => {
			if (_startupSyncRan || this.isSyncing) return;
			_startupSyncRan = true;
			this.syncNotes(false, 0, null, true);
		};
		if (typeof requestIdleCallback === 'function') {
			requestIdleCallback(() => runStartupSync(), { timeout: 1500 });
		} else {
			setTimeout(runStartupSync, 1500);
		}

		// Fetch the editor before the first note is opened
		if (!navigator.connection?.saveData) runWhenIdle(() => ensureEasyMDE().catch(() => {}));

		this.syncIntervalId = setInterval(() => {
			this.runFastS3StartupSync();
			this.syncNotes(false, 0, null, true);
		}, 60e3);

		window.addEventListener('online', () => {
			this.isOffline = false;
			this.loadGoogleIdentity(); // skipped at startup if the page opened offline
			this.showToast({ title: 'Online', description: 'Connection restored. Syncing...', quiet: true });
			this.runFastS3StartupSync();
			this.syncNotes(true);
		});

		document.addEventListener('visibilitychange', () => {
			if (document.visibilityState === 'visible') {
				this.runFastS3StartupSync();
			}
		});
		window.addEventListener('focus', () => {
			this.runFastS3StartupSync();
		});


		// Tag filters are cheap and exact, so they apply at once; free text waits for a typing pause. Any new filter starts at page 1.
		this.$watch('searchTag', (value) => {
			clearTimeout(_searchDebounceTimer);
			const applyQuery = () => {
				if (this.appliedQuery === value) return;
				this.appliedQuery = value;
				this.currentPage = 1;
				this.generateSuggestions();
			};
			const trimmed = value.trim();
			if (!trimmed || TAG_QUERY_RE.test(trimmed)) return applyQuery();
			_searchDebounceTimer = setTimeout(applyQuery, SEARCH_DEBOUNCE_MS);
		});

		// Offline indicator: shown until the browser reports a connection again
		window.addEventListener('offline', () => (this.isOffline = true));

		window.addEventListener('hashchange', () => this._syncTagsFromHash());

		// Add the keyboard shortcut listener
		window.addEventListener('keydown', (event) => {
			if ((event.ctrlKey || event.metaKey) && event.key === 's') {
				event.preventDefault();
				if (this.editingNoteId) {
					this.saveNote(true);
				} else {
					this.syncNotes(false, 0, null, true);
				}
			} else if ((event.ctrlKey || event.metaKey) && event.key === 'z') {
				if (!this.editingNoteId) {
					event.preventDefault();
					this.revertDelete();
				}
			} else if ((event.ctrlKey || event.metaKey) && event.key === 'n') {
				if (!this.editingNoteId) {
					event.preventDefault();
					this.createNewNote();
				}
			} else if ((event.ctrlKey || event.metaKey) && event.key === 'f') {
				if (!this.editingNoteId) {
					document.querySelector('#searchInput').focus();
				}
			} else if (event.key === 'Escape') {
				if (this.editingNoteId) {
					event.preventDefault();
					// (this.noteEditorContent != window.easyMDEInstance?.value()) && confirm('Save note before closing?') && this.saveNote(true);
					this.cancelEdit();
				}
			}
		});

		// window.addEventListener('popstate', (event) => {
		//     if (this.editingNoteId) {
		//         this.cancelEdit();
		//     }
		// });
	},

	// --- App Methods ---
	formatDate(isoString) {
		// return new Date(isoString).toLocaleString();
		return NOTE_DATE_FORMAT.format(new Date(isoString));
	},
	getNotePreview(note) {
		if (!note) return '<!-- EMPTY -->';
		if (note.isEncrypted) {
			return '**********';
		}
		if (note._preview !== undefined) return note._preview;
		const content = note.content;
		if (!content) return '<!-- EMPTY -->';
		// Truncate first, then clean newlines on the small slice — avoids scanning the whole body
		const slice = content.trim().substring(0, 300).replace(/(\r?\n)+/g, '\n');
		note._preview = `${slice}...`;
		return note._preview;
	},

	getNoteSyncStatus(note) {
		if (this.noteSyncStatus[note.id]) {
			return this.noteSyncStatus[note.id];
		}
		const hasSynced = this.lastSync && (new Date(note.updatedAt) <= new Date(this.lastSync));
		return { status: hasSynced ? 'ok' : 'idle', updatedAt: note.updatedAt };
	},

	getNoteSyncIconClass(status) {
		switch(status) {
			case 'ok':
				return { icon: 'check', color: 'text-green-400', bg: 'bg-green-50' };
			case 'syncing':
				return { icon: 'loader', color: 'text-blue-500', bg: 'bg-blue-100' };
			case 'partial':
				return { icon: 'alert-triangle', color: 'text-yellow-500', bg: 'bg-yellow-100' };
			case 'error':
				return { icon: 'x-circle', color: 'text-red-500', bg: 'bg-red-100' };
			case 'idle':
				return { icon: 'clock', color: 'text-gray-400', bg: 'bg-gray-100' };
			default:
				return { icon: 'clock', color: 'text-gray-400', bg: 'bg-gray-100' };
		}
	},

	getNoteSyncIcon(status) {
		switch(status) {
			case 'ok': return '✓';
			case 'syncing': return '⟳';
			case 'partial': return '⚠';
			case 'error': return '✗';
			case 'idle': return '○';
			default: return '○';
		}
	},

	getProviderIcon(provider) {
		switch(provider) {
			case 's3':
				return `<svg class="w-2.5 h-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"></ellipse><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"></path><path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3"></path></svg>`;
			case 'gdrive':
				return `<svg class="w-2.5 h-2.5" viewBox="0 0 24 24" fill="currentColor"><path d="M8.2 14.28L4.36 21H12.2l3.84-6.72H8.2zm14.1-1.74l-3.84-6.72H10.6l3.84 6.72h7.86zm-5.63.87l-3.84-6.72L5 13.41l3.84 6.72 7.83-6.72z" /></svg>`;
			case 'git':
				return `<svg class="w-2.5 h-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"></line><circle cx="18" cy="6" r="3"></circle><circle cx="6" cy="18" r="3"></circle><path d="M18 9a9 9 0 0 1-9 9"></path><circle cx="6" cy="6" r="3"></circle></svg>`;
			case 'ipfs':
				return `<svg class="w-2.5 h-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2L2 7v10l10 5 10-5V7L12 2z"></path><path d="M12 22V12"></path><path d="M12 12L2 7"></path><path d="M12 12l10-5"></path></svg>`;
			case 'nostr':
				return `<svg class="w-2.5 h-2.5" viewBox="0 0 24 24" fill="currentColor"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" /></svg>`;
			default:
				return `<svg class="w-2.5 h-2.5" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="12" r="10" /></svg>`;
		}
	},

	getProviderName(provider) {
		switch(provider) {
			case 's3': return 'S3';
			case 'gdrive': return 'Drive';
			case 'git': return 'Git';
			case 'ipfs': return 'IPFS';
			case 'nostr': return 'Nostr';
			default: return provider;
		}
	},

	getProviderSyncIconClass(status) {
		switch(status) {
			case 'ok':
				return { color: 'text-green-400', bg: 'bg-green-50' };
			case 'syncing':
				return { color: 'text-blue-400', bg: 'bg-blue-50' };
			case 'partial':
				return { color: 'text-yellow-400', bg: 'bg-yellow-50' };
			case 'error':
				return { color: 'text-red-400', bg: 'bg-red-50' };
			case 'idle':
				return { color: 'text-gray-300', bg: 'bg-gray-50' };
			default:
				return { color: 'text-gray-300', bg: 'bg-gray-50' };
		}
	},

	// One status lookup per card render, in display order, with title and classes precomputed for the template
	getNoteProviderStatuses(note) {
		const statusByProvider = this.getNoteSyncStatusByProvider(note);
		return NOTE_PROVIDER_ORDER.filter((provider) => statusByProvider[provider]).map((provider) => {
			const status = statusByProvider[provider].status || 'idle';
			const { color, bg } = this.getProviderSyncIconClass(status);
			return { provider, title: this.getProviderName(provider) + ': ' + status, className: color + ' ' + bg };
		});
	},

	getNoteSyncStatusByProvider(note) {
		let allStatus = this.noteSyncStatus[note.id];
		
		if (!allStatus) {
			allStatus = {};
			const hasSynced = this.lastSync && (new Date(note.updatedAt) <= new Date(this.lastSync));
			const defaultStatus = hasSynced ? 'ok' : 'idle';
			
			if (this.s3Bucket) allStatus.s3 = { status: defaultStatus };
			if (this.gdriveStore && this.gdriveStore.connected) allStatus.gdrive = { status: defaultStatus };
			if (this.gitRepoUrl) allStatus.git = { status: defaultStatus };
			if (this.isIpfsActive()) allStatus.ipfs = { status: defaultStatus };
			if (this.isNostrActive()) allStatus.nostr = { status: defaultStatus };
			return allStatus;
		}

		// If it's an old format (single status), convert it
		if (allStatus.status && typeof allStatus.status === 'string') {
			const converted = {};
			if (this.s3Bucket) converted.s3 = allStatus;
			if (this.gdriveStore && this.gdriveStore.connected) converted.gdrive = allStatus;
			if (this.gitRepoUrl) converted.git = allStatus;
			if (this.isIpfsActive()) converted.ipfs = allStatus;
			if (this.isNostrActive()) converted.nostr = allStatus;
			
			if (Object.keys(converted).length === 0) {
				return { s3: allStatus, gdrive: allStatus, git: allStatus, ipfs: allStatus, nostr: allStatus };
			}
			return converted;
		}
		return allStatus;
	},

	// IPFS and Nostr are switched off for now (scripts disabled in index.html), so do not show their notes as synced
	isIpfsActive() {
		return !this.disableIPFS && typeof _GLOBAL.listNotesInIPFS === 'function' && !!(this.useDirectIpfs || this.pinataJwt || this.pinataApiKey);
	},

	isNostrActive() {
		return typeof _GLOBAL.fetchAndDecryptEventsFromRelays === 'function' && !!this.nostrPrivateKey;
	},

	syncProviders() {
		const providers = [];
		if (this.s3Bucket) providers.push('s3');
		if (this.gdriveStore && this.gdriveStore.connected) providers.push('gdrive');
		if (this.gitRepoUrl) providers.push('git');
		if (this.isIpfsActive()) providers.push('ipfs');
		if (this.isNostrActive()) providers.push('nostr');
		return providers;
	},

	_providerStatusFor(providers) {
		const entry = {};
		for (const p of providers) {
			entry[p] = { status: 'idle', updatedAt: new Date().toISOString() };
		}
		return entry;
	},

	// Mark a provider's sync status for notes. When noteIds is null, targets the notes
	// currently on screen (paginatedNotes). Idempotent: skips providers already at status,
	// so bursty sync progress events don't cause repeated reactive re-renders.
	markProviderStatus(provider, status, noteIds) {
		const visibleIds = noteIds && noteIds.length > 0
			? new Set(noteIds)
			: new Set((this.paginatedNotes && this.paginatedNotes.length > 0 ? this.paginatedNotes : this.notes).map(n => n.id));
		for (const id of visibleIds) {
			let entry = this.noteSyncStatus[id];
			if (!entry || (entry.status && typeof entry.status === 'string')) {
				entry = this._providerStatusFor(this.syncProviders());
				this.noteSyncStatus[id] = entry;
			}
			if (entry && typeof entry === 'object' && !entry.status && entry[provider]?.status !== status) {
				entry[provider] = { status, updatedAt: new Date().toISOString() };
			}
		}
	},


	getNoteSummary(note) {
		const status = this.getNoteSyncStatus(note);
		const syncInfo = this.getNoteSyncIconClass(status.status);
		return `<span class="flex items-center gap-2">
				<span class="text-xs ${syncInfo.color} ${syncInfo.bg} rounded-full p-1.5 shadow-sm">
					${status.status === 'ok' ? '✓' : status.status === 'syncing' ? '⟳' : status.status === 'partial' ? '⚠' : status.status === 'error' ? '✗' : '○'}
				</span>
				<span class="font-medium">
					${note.title}
				</span>
				<span class="text-xs ${status.status === 'ok' ? 'text-green-600' : status.status === 'syncing' ? 'text-blue-600' : status.status === 'partial' ? 'text-yellow-600' : status.status === 'error' ? 'text-red-600' : 'text-gray-600'} ml-2">
					${status.status}
				</span>
			</span>`;
	},

	getCoverImage(note) {
		if (note?._cover) return note._cover;
		if (!note?.content) return null;
		const match = note.content.match(/!\[.*\]\((.*)\)/);
		if (!match) return null;
		try {
			note._cover = new URL(match[1]).href;
			return match[1];
		} catch (e) { return null }
	},

	getNoteColor(note) {
		if (!note) return this.darkMode ? 'rgba(31, 41, 55, 1)' : 'rgba(255, 255, 255, 1)';

		const {id, title, content, tags} = note;

		/* v3: Content modulo 3 rbga */
		let items = tags.length ? [...tags] : [title, content, id].join(' ').split(/\W/).slice(0, 9);
		for (let i=0; i<3; i++) items[i] = items.filter((x, j) => j%3 == i).reduce((a, x) => a + x, '');
		// let rgba = `rgba(${hashColor(items[2])}, ${hashColor(items[1])}, ${hashColor(items[0])}, ${this.darkMode ? '0.5' : '0.6'})`;
		// DEPRECATED: random RGB gave pale/muddy results
		// let rgba = `rgb(${hashColor(items[2])}, ${hashColor(items[1])}, ${hashColor(items[0])})`;
		// return rgba;

		/* v4: hash picks hue only; fixed saturation/lightness keeps every note vivid and readable */
		const hue = (hashColor(items[2]) * 3 + hashColor(items[1]) * 5 + hashColor(items[0]) * 7) % 360;
		return this.darkMode ? `hsl(${hue}, 70%, 68%)` : `hsl(${hue}, 65%, 40%)`;

		const text = tags?.[0] || title.substr(0, 18);
		let hash = hashText(text);

		/* v1: HSL generation */
		const h = hash % 360; // Hue component (0-359)
		const s = this.darkMode ? '20%' : '80%'; // Saturation
		const l = this.darkMode ? '40%' : '85%'; // Lightness
		return `hsl(${h}, ${s}, ${l})`;

		/* v2: Palette Preset */
		const PALETTE = [
			'#37BC9B'/*MINT*/, '#3BAFDA'/*AQUA*/, '#48CFAD'/*MINT*/, '#4A89DC'/*BLUE JEANS*/, '#4FC1E9'/*AQUA*/,
			'#5D9CEC'/*BLUE JEANS*/, '#6A50A7'/*PLUM*/, '#7DB1B1'/*TEAL*/, '#8067B7'/*PLUM*/, '#8CC152'/*GRASS*/,
			'#967ADC'/*LAVANDER*/, '#A0CECB'/*TEAL*/, '#A0D468'/*GRASS*/, '#AC92EC'/*LAVANDER*/, '#BF263C'/*RUBY*/,
			'#D770AD'/*PINK ROSE*/, '#D8334A'/*RUBY*/, '#DA4453'/*GRAPEFRUIT*/, '#E0C341'/*STRAW*/,
			'#E8CE4D'/*STRAW*/, '#E9573F'/*BITTERSWEET*/, '#EC87C0'/*PINK ROSE*/, '#ED5565'/*GRAPEFRUIT*/,
			'#F6BB42'/*SUNFLOWER*/, '#FC6E51'/*BITTERSWEET*/, '#FFCE54'/*SUNFLOWER*/,
		];
		const color = PALETTE[hash % PALETTE.length] + (this.darkMode ? '66' : 'CC');
		return color;
	},

	showToast({ title, description, variant = 'default', duration = 3e3, quiet }) {
		const id = `toast-${this.toastIdCounter++}`;
		const newToast = { id, title, description, variant, show: true };

		if (false && !quiet) this.toasts.push(newToast);

		let text = description || title;
		console.log('showToast', text);

		this.syncStatusMessage = text;

		setTimeout(() => {
			this.dismissToast(id);
			if (this.syncStatusMessage === text) {
				this.syncStatusMessage = '';
			}
		}, duration);
	},

	dismissToast(id) {
		this.toasts = this.toasts.map(toast =>
			toast.id === id ? { ...toast, show: false } : toast
		);
		setTimeout(() => {
			this.toasts = this.toasts.filter(toast => toast.id !== id);
		}, 300);
	},

	toggleDarkMode() {
		this.darkMode = !this.darkMode;
	},
	async handleCredentialResponse(response) {
		try {
			const decoded = await verifyGoogleJwt(response.credential, this.GOOGLE_CLIENT_ID);

			if (!decoded) {
				throw new Error("Invalid JWT signature or claims.");
			}

			const newUser = {
				id: decoded.sub,
				name: decoded.name,
				email: decoded.email,
				picture: decoded.picture,
			};
			this.user = newUser;
			localStorage.setItem('feathernote-user', JSON.stringify(newUser));
			localStorage.setItem('feathernote-has-logged-in', 'true');
			this.showToast({ title: 'Signed In', description: `Welcome, ${newUser.name}!` });

			// if (confirm('Signed in. Do you want to connect to Google Drive (optional)?')) {
			// 	this.signInToGoogleDrive();
			// }
		} catch (error) {
			console.error("Error processing credential:", error);
			this.showToast({ variant: 'error', title: 'Sign In Failed', description: 'Could not verify Google credential. ' + error.message });
		}
	},

	initializeGoogleOneTap() {
		if (window.google && window.google.accounts) {
			window.google.accounts.id.initialize({
				client_id: this.GOOGLE_CLIENT_ID,
				callback: (response) => this.handleCredentialResponse(response),
				auto_select: false,
				use_fedcm_for_prompt: true,
			});
		} else {
			console.error("Google Identity Services script not loaded or not ready.");
		}
	},

	// Google Identity Services needs the network: skip while offline (no failed request) and retry from the 'online' event
	loadGoogleIdentity() {
		if (this.isGsiLoaded || !navigator.onLine) return;
		if (document.querySelector('script[src="https://accounts.google.com/gsi/client"]')) return;
		const gsi = document.createElement('script');
		gsi.src = 'https://accounts.google.com/gsi/client';
		gsi.async = true;
		gsi.defer = true;
		gsi.onload = () => { this.isGsiLoaded = true; if (typeof gisLoaded === 'function') gisLoaded(); };
		gsi.onerror = () => gsi.remove(); // lets the next 'online' event try again
		document.body.appendChild(gsi);
	},

	signIn() {
		if (!this.GOOGLE_CLIENT_ID) {
			this.showToast({ variant: 'error', title: 'Configuration Error', description: 'Google Client ID is not configured.' });
			return;
		}
		if (this.isGsiLoaded && window.google) {
			this.initializeGoogleOneTap();
			window.google.accounts.id.prompt();
		} else {
			this.showToast({ variant: 'error', title: 'Sign In Error', description: 'Google Identity Services not loaded or ready. Please try again.' });
		}
	},

	signOut() {
		if (confirm('Are you sure you want to sign out?')) {
			this.user = null;
			localStorage.removeItem('feathernote-user');
			localStorage.removeItem('feathernote-has-logged-in');
			if (window.google && window.google.accounts) {
				window.google.accounts.id.disableAutoSelect();
			}

			this.signOutFromGoogleDrive();
			this.showToast({ title: 'Signed Out', description: 'You have been signed out.' });
		}
	},

	async signInToGoogleDrive() {
		await ensureGDrive().catch((e) => console.warn('Google Drive load failed:', e));
		if (typeof signInToGoogleDrive === 'function') {
			signInToGoogleDrive();
		} else {
			this.showToast({ variant: 'error', title: 'Error', description: 'Google Drive sync is not initialized.' });
		}
	},

	signOutFromGoogleDrive() {
		if (typeof signOutFromGoogleDrive === 'function') {
			signOutFromGoogleDrive();
			this.gdriveStore.connected = false;
			this.gdriveStore.user = null;
			this.showToast({ title: 'Disconnected', description: 'You have been disconnected from Google Drive.' });
		}
	},



	// --- Notification Methods (Local) ---
	initNotifications() {
		if (!('Notification' in window) || !navigator.serviceWorker) {
			console.warn('Notifications API not supported.');
			return;
		}
		this.notificationPermissionStatus = Notification.permission;
		this.notificationsEnabled = this.notificationPermissionStatus === 'granted';
	},

	async togglePushNotifications() { // Name kept for consistency in UI
		if (this.notificationPermissionStatus !== 'granted') {
			this.notificationPermissionStatus = await Notification.requestPermission();
			this.notificationsEnabled = this.notificationPermissionStatus === 'granted';
			if (this.notificationsEnabled) {
				this.showToast({ title: 'Notifications Enabled', description: 'You can now set reminders on notes.' });
				this.scheduleAllFutureReminders();
			} else {
				this.showToast({ variant: 'error', title: 'Notifications Disabled', description: 'Permission was not granted.' });
			}
		} else {
			this.showToast({ title: 'Permissions', description: 'To disable notifications, manage permissions in your browser settings.' });
		}
	},

	scheduleNotification(note, askToSyncToCalendar = false) {
		if (!note || !note.reminder) {
			return;
		}

		this.cancelNotification(note);

		const offset = new Date().getTimezoneOffset(); // Offset in minutes
		const sign = offset > 0 ? '-' : '+';
		const absOffset = Math.abs(offset);
		const hours = Math.floor(absOffset / 60);
		const minutes = absOffset % 60;

		const reminderTime = new Date(`${note.reminder}:00.000`).getTime();
		const now = new Date().getTime();
		const delay = reminderTime - now;

		console.log('scheduleNotification', new Date(reminderTime), new Date(), delay, 'ms');

		if (delay <= 0) return;

		if (this.firebaseScheduleUrl && this.firebaseConfig) {
			this.scheduleFirebaseNotification(note, delay);
		}

		this.scheduledNotifications[note.id] = setTimeout(() => {
			navigator.serviceWorker.ready.then(registration => {
				registration.showNotification(note.title, {
					body: note.content.substring(0, 100),
					icon: '/favicon.png',
					badge: '/favicon.png',
					data: { url: `/#note/${note.id}` }
				});
			});
		}, delay);
		console.log(`Reminder scheduled for note "${note.title}" in ${Math.floor(delay / 60e3)} minutes`);

		navigator.serviceWorker.ready.then(registration => {
			if (registration.active) {
				registration.active.postMessage({
					action: 'SCHEDULE_NOTIFICATION',
					id: note.id,
					title: note.title,
					content: note.content ? note.content.substring(0, 100) : '',
					delay: delay,
					url: `/#note/${note.id}`
				});
				console.log(`Reminder scheduled (SW) for note "${note.title}" in ${Math.floor(delay / 60e3)} minutes`);
			}
		});

		if (askToSyncToCalendar) {
			if (confirm('Do you want to add this reminder to your Google Calendar?')) {
				this.addEventToGoogleCalendar(note);
			}
		}
	},

	async addEventToGoogleCalendar(note) {
		if (!this.GOOGLE_CLIENT_ID || !this.isGsiLoaded || !window.google) {
			this.showToast({ variant: 'error', title: 'Error', description: 'Google services not available.' });
			return;
		}

		const createEvent = async (accessToken) => {
			const reminderDate = new Date(`${note.reminder}:00`);
			const event = {
				'summary': note.title,
				'description': note.content,
				'start': {
					'dateTime': reminderDate.toISOString(),
					'timeZone': Intl.DateTimeFormat().resolvedOptions().timeZone
				},
				'end': {
					'dateTime': new Date(reminderDate.getTime() + 60 * 60 * 1000).toISOString(),
					'timeZone': Intl.DateTimeFormat().resolvedOptions().timeZone
				},
				'reminders': {
					'useDefault': false,
					'overrides': [
						{'method': 'popup', 'minutes': 10}
					]
				}
			};

			const response = await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
				method: 'POST',
				headers: {
					'Authorization': `Bearer ${accessToken}`,
					'Content-Type': 'application/json'
				},
				body: JSON.stringify(event)
			});

			if (response.ok) {
				this.showToast({ title: 'Success', description: 'Event added to Google Calendar.' });
				return true;
			} else {
				if (response.status === 401) return false; // Token expired
				const err = await response.json();
				this.showToast({ variant: 'error', title: 'Calendar Error', description: err.error.message });
				return true; // Error handled, don't retry
			}
		};

		let tokenInfo = null;
		try {
			tokenInfo = JSON.parse(localStorage.getItem('feathernote-calendar-token-info'));
		} catch (e) {
			// ignore
		}

		if (tokenInfo && tokenInfo.access_token && new Date().getTime() < tokenInfo.expiry) {
			const success = await createEvent(tokenInfo.access_token);
			if (success) return;
		}

		const tokenClient = google.accounts.oauth2.initTokenClient({
			client_id: this.GOOGLE_CLIENT_ID,
			scope: 'https://www.googleapis.com/auth/calendar.events',
			callback: async (tokenResponse) => {
				if (tokenResponse && tokenResponse.access_token) {
					const expiry = new Date().getTime() + (tokenResponse.expires_in * 1000) - 60000;
					localStorage.setItem('feathernote-calendar-token-info', JSON.stringify({
						access_token: tokenResponse.access_token,
						expiry: expiry
					}));

					await createEvent(tokenResponse.access_token);
				}
			},
		});

		tokenClient.requestAccessToken({prompt: ''});
	},

	async initFirebase() {
		if (window.firebase && window.firebase.messaging) return true;

		try {
			await Promise.all([
				loadScript('https://www.gstatic.com/firebasejs/9.23.0/firebase-app-compat.js', 'firebase-app-js'),
				loadScript('https://www.gstatic.com/firebasejs/9.23.0/firebase-messaging-compat.js', 'firebase-messaging-js')
			]);

			if (!this.firebaseConfig) {
				console.warn('Firebase config is missing.');
				return false;
			}

			const config = JSON.parse(this.firebaseConfig);
			if (!firebase.apps.length) {
				firebase.initializeApp(config);
			}
			return true;
		} catch (e) {
			console.error('Failed to init Firebase:', e);
			this.showToast({ variant: 'error', title: 'Firebase Error', description: 'Could not load Firebase SDK.' });
			return false;
		}
	},

	async scheduleFirebaseNotification(note, delay) {
		if (!this.firebaseScheduleUrl) return false;

		const ready = await this.initFirebase();
		if (!ready) return false;

		try {
			const messaging = firebase.messaging();
			const token = await messaging.getToken({ vapidKey: this.firebaseVapidKey });

			if (!token) {
				throw new Error('No FCM registration token available.');
			}

			const payload = {
				token: token,
				noteId: note.id,
				title: note.title,
				body: note.content ? note.content.substring(0, 100) : '',
				scheduledTime: new Date(new Date().getTime() + delay).toISOString(),
				url: window.location.origin + `/#note/${note.id}`
			};

			const response = await fetch(this.firebaseScheduleUrl, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload)
			});

			if (!response.ok) {
				throw new Error('Schedule request failed: ' + response.statusText);
			}

			console.log(`Firebase notification scheduled for note "${note.title}"`);
			this.showToast({ quiet: true, title: 'Cloud Reminder Set', description: 'Notification scheduled via Firebase.' });
			return true;

		} catch (e) {
			console.error('Firebase schedule error:', e);
			this.showToast({ variant: 'error', title: 'Schedule Failed', description: 'Could not schedule cloud notification: ' + e.message });
			return false;
		}
	},

	cancelNotification(note) {
		if (!note || !note.reminder) return;

		if (this.scheduledNotifications[note.id]) {
			clearTimeout(this.scheduledNotifications[note.id]);
			delete this.scheduledNotifications[note.id];
			// console.log(`Cancelled reminder for note ${note.id}`);
		}

		navigator.serviceWorker.ready.then(registration => {
			if (registration.active) {
				registration.active.postMessage({
					action: 'CANCEL_NOTIFICATION',
					id: note.id
				});
				// console.log(`Cancelled reminder (SW) for note ${note.id}`);
			}
		});
	},

	scheduleAllFutureReminders() {
		console.log('scheduleAllFutureReminders');
		if (this.notificationPermissionStatus !== 'granted') return;
		this.notes.forEach(note => this.scheduleNotification(note));
	},

	// --- App Badging Methods ---
	async updateAppBadge() {
		return;
		if ('setAppBadge' in navigator) {
			const reminderNotesCount = this.notes.filter(note => !!note.reminder).length;
			if (reminderNotesCount > 0) {
				await navigator.setAppBadge(reminderNotesCount);
				console.log(`App badge set to ${reminderNotesCount} reminders`);
			} else {
				await navigator.clearAppBadge();
				// console.log('App badge cleared.');
			}
		}
	},

	// --- Note Manager Methods ---
	async generateSuggestions() {
		if (!this.miniSearch || this.searchTag?.trim() === '') return (this.suggestions = []);

		this.suggestions = this.miniSearch?.autoSuggest(this.searchTag, {
			prefix: true,
			fuzzy: 0.2,
			combineWith: 'AND'
		}) || [];
	},

	async loadNotesFromCacheAndFetch() {
		// Show cached notes immediately for instant UI — don't wait for DB
		try {
			const cachedNotes = localStorage.getItem('feathernote-notes-cache');
			if (cachedNotes) {
				const parsed = YAML.parse(cachedNotes);
				if (Array.isArray(parsed) && parsed.length > 0) {
					this.notes = parsed;
					// Re-index cache notes into MiniSearch immediately so search works
					if (this.miniSearch) {
						this.miniSearch.removeAll();
						this.miniSearch.addAll(parsed);
						this._indexedNoteSig = new Map(parsed.map(n => [n.id, (n.title||'')+(n.content||'')]));
					}
				}
			}
		} catch (error) {
			console.error('Error loading notes from cache:', error);
			localStorage.removeItem('feathernote-notes-cache');
		}

		// Fetch latest from DB in background — UI already showing cached data
		await this.fetchNotes();
	},

	async fetchLatestS3FastSync() {
		const storedData = await getEncryptedSettingsDB();
		if (!storedData?.encryptedSettings) return { notes: [], metas: [] };

		const userId = this.user?.id || null;
		const creds = await decryptSettings(storedData.encryptedSettings, userId);
		if (!creds?.secretAccessKey) return { notes: [], metas: [] };

		return fetchLatestS3FastSync({ credentials: creds, limit: MAX_FAST_SYNC_NOTES });
	},

	async runFastS3StartupSync() {
		if (!navigator.onLine) return;
		if (this.isFastS3Running) return;
		this.isFastS3Running = true;

		try {
			const fastResult = await this.fetchLatestS3FastSync();
			if (!fastResult?.notes?.length) return;

			const incoming = fastResult.notes.filter((remote) => {
				const local = this.getNote(remote.id);
				if (!local) return true;
				return new Date(remote.updatedAt) > new Date(local.updatedAt);
			});

			if (!incoming.length) return;

			for (const note of incoming) {
				await this.mergeRemoteNote(note);
				await new Promise((resolve) => setTimeout(resolve, 0));
			}

			await this.fetchNotes();
			await this.updateNotesCache();
		} catch (error) {
			console.warn('Fast S3 startup sync failed:', error?.message || error);
		} finally {
			this.isFastS3Running = false;
		}
	},

	async updateNotesCache() {
		try {
			let saved = this.notes?.slice?.(0, 12);

			localStorage.setItem('feathernote-notes-cache', YAML.stringify(saved));
		} catch (error) {
			console.error('Error updating notes cache:', error);
		}
	},

	async fetchNotes() {
		this.loading = true;
		try {
			const notesFromDB = await getNotesDB();
			const sorted = notesFromDB.sort((a, b) => (b.priority || 0) - (a.priority || 0) || new Date(b.updatedAt) - new Date(a.updatedAt));

			// Deduplicate
			const seen = new Set();
			const uniqueNotes = [];
			for (const note of sorted) {
				if (!seen.has(note.id)) {
					seen.add(note.id);
					uniqueNotes.push(note);
				}
			}

			this.notes = uniqueNotes;
			this.updateAppBadge();

			// Rebuild MiniSearch index efficiently — only add/update notes that changed
			if (this.miniSearch) {
				this._indexedNoteSig = this._indexedNoteSig || new Map();
				const currentIds = new Set();
				for (const note of uniqueNotes) { // the plain array: reading this.notes goes through Alpine's proxies
					currentIds.add(note.id);
					const sig = (note.title || '') + (note.content || '');
					if (this._indexedNoteSig.get(note.id) !== sig) {
						if (this.miniSearch.has(note.id)) this.miniSearch.discard(note.id); // add() throws on an id it already has
						this.miniSearch.add(note);
						this._indexedNoteSig.set(note.id, sig);
					}
				}
				for (const id of this._indexedNoteSig.keys()) {
					if (!currentIds.has(id)) {
						// DEPRECATED: this.miniSearch.remove(id); // remove() needs the whole note and throws on an id
						if (this.miniSearch.has(id)) this.miniSearch.discard(id);
						this._indexedNoteSig.delete(id);
					}
				}
			}

			this.updateNotesCache();
		} catch (error) {
			console.error('Error in fetchNotes:', error);
			this.showToast({ variant: 'error', title: 'Error', description: 'Could not load notes.' });
		} finally {
			this.loading = false;
			// Defer reminder scheduling to avoid blocking the fetch completion
			setTimeout(() => this.scheduleAllFutureReminders(), 0);
		}
	},

	async addNote(title, content, reminder, tags, bodyEncoded, isEncrypted = false) {
		try {
			const now = new Date().toISOString();
			const newNote = {
				id: generateUniqueId(title),
				title,
				content,
				createdAt: now,
				updatedAt: now,
				reminder: reminder || undefined,
				tags: tags || [],
				priority: 0,
				bodyEncoded: bodyEncoded !== false,
				isEncrypted: !!isEncrypted,
			};
			await addNoteDB(newNote);
			this.notes.unshift(newNote);
			this.scheduleNotification(newNote, !!reminder);
			this.updateAppBadge();
			this.miniSearch?.add(newNote);
			(this._indexedNoteSig = this._indexedNoteSig || new Map()).set(newNote.id, (newNote.title || '') + (newNote.content || ''));
			this.updateNotesCache();
			// this.showToast({ title: 'Note Added', description: 'New note created.' });
			this.syncNotes(false, 1, [newNote]);
			return newNote;
		} catch (error) {
			console.error('Error in addNote:', error);
			this.showToast({ variant: 'error', title: 'Error', description: 'Could not create note.' });
			return null;
		}
	},

	async updateNote(id, updates, isSilent = false) {
		try {
			const noteToUpdate = await getNoteDB(id);
			if (!noteToUpdate) throw new Error('Note not found');

			// Only update timestamp if content, title, or tags have changed
			const titleChanged = updates.title && (noteToUpdate.title !== updates.title);
			const contentChanged = updates.content && (noteToUpdate.content !== updates.content);
			const tagsChanged = updates.tags && (JSON.stringify(noteToUpdate.tags || []) !== JSON.stringify(updates.tags || []));
			const priorityChanged = updates.priority !== undefined && noteToUpdate.priority !== updates.priority;

			if (titleChanged || contentChanged || tagsChanged || priorityChanged) {
				updates.updatedAt = new Date().toISOString();
			}

			const updatedNote = { ...noteToUpdate, ...updates };
			await updateNoteDB(updatedNote);
			this.notes = this.notes.map(note => note.id === id ? updatedNote : note);
			this.scheduleNotification(updatedNote, !!updates.reminder);
			this.updateAppBadge();
			// this.miniSearch?.removeAll();

			// DEPRECATED: if (this.miniSearch && !this.miniSearch.has(updatedNote.id)) this.miniSearch.add(updatedNote); // kept the old text searchable after an edit
			const isIndexed = this.miniSearch?.has(updatedNote.id);
			if (this.miniSearch && (!isIndexed || titleChanged || contentChanged || tagsChanged)) {
				if (isIndexed) this.miniSearch.discard(updatedNote.id);
				this.miniSearch.add(updatedNote);
			}
			(this._indexedNoteSig = this._indexedNoteSig || new Map()).set(updatedNote.id, (updatedNote.title || '') + (updatedNote.content || ''));
			this.updateNotesCache();

			if (!isSilent) {
				this.showToast({ quiet: true, title: 'Note Updated', description: 'Note saved successfully.' });
			}
			this.syncNotes(isSilent, 1, [updatedNote]);
		} catch (error) {
			console.error('Error in updateNote:', error);
			if (!isSilent) {
				this.showToast({ variant: 'error', title: 'Error', description: 'Could not update note.' });
			}
		}
	},

	async autosaveCurrentNote() {
		if (this.isSyncing) return; // Don't autosave while a sync is in progress
		if (!this.editingNoteId || !this.noteEditorNoteId || this.noteEditorNoteId === 'new') {
			return;
		}

		const id = this.noteEditorNoteId;
		const noteInDb = await this.getNote(id);
		if (!noteInDb) return;

		const content = window.easyMDEInstance?.value();
		if (content === null || content === undefined) return;

		let finalContent = content;
		if (this.noteEditorIsEncrypted) {
			if (!this.currentNotePassword) {
				return; // Cannot safely encrypt without password, skip autosave
			}
			finalContent = await _GLOBAL.encrypt(finalContent, this.currentNotePassword);
		}

		const noteData = {
			title: this.noteEditorTitle.trim() || ('Note at ' + new Date().toString().substr(0, 21)),
			content: finalContent,
			reminder: this.noteEditorReminder.trim() !== '' ? this.noteEditorReminder : undefined,
			tags: this.noteEditorTags.split(',').map(tag => tag.trim()).filter(tag => tag),
			isEncrypted: this.noteEditorIsEncrypted,
		};

		if (noteInDb.title === noteData.title &&
			noteInDb.content === noteData.content &&
			(noteInDb.reminder || undefined) === noteData.reminder &&
			JSON.stringify(noteInDb.tags || []) === JSON.stringify(noteData.tags)) {
			return;
		}

		console.log(`Autosaving note ${id}...`);

		await this.updateNote(id, noteData, true);
	},

	async revertDelete() {
		if (this.deletedNotesStack.length === 0) {
			this.showToast({ title: 'Nothing to Undo', description: '' });
			return;
		}

		// DEPRECATED: const noteToRestore = this.deletedNotesStack.pop(); // IndexedDB cannot store Alpine's proxies, so undo failed
		const noteToRestore = JSON.parse(JSON.stringify(this.deletedNotesStack.pop()));
		if (!noteToRestore) return;
		// The deletion may already be on other devices, and they would delete this id again, so restore under a new one.
		// The old id stays in the deletion queue.
		noteToRestore.id = generateUniqueId(noteToRestore.title);

		// Add back to local state and DB
		this.notes.unshift(noteToRestore);
		await addNoteDB(noteToRestore);
		if (this.miniSearch && !this.miniSearch.has(noteToRestore.id)) this.miniSearch.add(noteToRestore);
		(this._indexedNoteSig = this._indexedNoteSig || new Map()).set(noteToRestore.id, (noteToRestore.title || '') + (noteToRestore.content || ''));
		this.updateNotesCache();

		// DEPRECATED: removed the id from the deletion queue; the restored note now has its own id
		this.syncNotes(true);

		this.showToast({ title: 'Note Restored', description: `"${noteToRestore.title}" has been restored.` });
	},

	async increasePriority(noteId) {
		const note = this.notes.find(n => n.id === noteId);
		if (note) {
			const newPriority = (note.priority || 0) + 1;
			await this.updateNote(noteId, { priority: newPriority }, true);
			this.notes.find(n => n.id === noteId).priority = newPriority;
			this.notes.sort((a, b) => (b.priority || 0) - (a.priority || 0) || new Date(b.updatedAt) - new Date(a.updatedAt));
			this.updateNotesCache();
		}
	},

	async decreasePriority(noteId) {
		const note = this.notes.find(n => n.id === noteId);
		if (note) {
			const newPriority = (note.priority || 0) - 1;
			await this.updateNote(noteId, { priority: newPriority }, true);
			this.notes.find(n => n.id === noteId).priority = newPriority;
			this.notes.sort((a, b) => (b.priority || 0) - (a.priority || 0) || new Date(b.updatedAt) - new Date(a.updatedAt));
			this.updateNotesCache();
		}
	},

	async deleteNote(id) {
		try {
			const noteToDelete = this.notes.find(note => note.id === id);
			if (noteToDelete) {
				if (window.easyMDEInstance?.value?.()?.length || noteToDelete.content?.length) {
					if (!confirm(`Delete note "${noteToDelete.title || noteToDelete.id}" #${noteToDelete.id} ?`)) return;
				}

				this.deletedNotesStack.push({ ...noteToDelete }); // For session-only undo
			}

			// Delete from local DB
			await deleteNoteDB(id);

			// Remove from UI
			this.notes = this.notes.filter((note) => note.id !== id);
			// DEPRECATED: this.miniSearch?.remove(id); // threw on an id, so the deletion was never queued for sync
			if (this.miniSearch?.has(id)) this.miniSearch.discard(id);
			this._indexedNoteSig?.delete(id);
			this.updateNotesCache();

			// Add to deletion queue for next sync
			if (!this.deletedNoteIds.includes(id)) {
				this.deletedNoteIds.push(id);
				localStorage.setItem('feathernote-deleted-note-ids', JSON.stringify(this.deletedNoteIds));
			}

			this.showToast({ title: 'Note Deleted', description: 'Press Ctrl+Z to undo.' });
			this.cancelEdit();

			// Trigger a silent sync to process the remote deletion
			this.syncNotes(true);

		} catch (error) {
			console.error('Error in deleteNote:', error);
			this.showToast({ variant: 'error', title: 'Error', description: 'Could not delete note locally.' });
		}
	},

	async getNote(id) {
		try {
			return await getNoteDB(id);
		} catch (error) {
			console.error('Error in getNote:', error);
			this.showToast({ variant: 'error', title: 'Error', description: 'Could not fetch note.' });
			return undefined;
		}
	},

	async mergeRemoteNote(remoteNote) {
		const localNote = await this.getNote(remoteNote.id);

		// Condition 1: Is the user editing this specific note?
		const isEditingThisNote = this.editingNoteId === remoteNote.id;

		// Condition 2: Has the user made changes?
		const localContent = window.easyMDEInstance?.value();
		const hasUserMadeChanges = this.noteEditorBaseContent && localContent && this.noteEditorBaseContent !== localContent;

		// Condition 3: Is the remote note newer than the base version the user started with?
		// And also newer than the last local save?
		const isRemoteNewer = localNote && new Date(remoteNote.updatedAt) > new Date(localNote.updatedAt);

		// Attempt to decrypt remote note if it is encrypted and we are actively editing it
		let finalRemoteContent = remoteNote.content;
		let remoteDecryptedSuccessfully = true;

		if (isEditingThisNote && remoteNote.isEncrypted) {
			if (this.currentNotePassword) {
				try {
					finalRemoteContent = await _GLOBAL.decrypt(remoteNote.content, this.currentNotePassword);
				} catch (e) {
					console.error("Failed to decrypt remote note content during sync/merge:", e);
					remoteDecryptedSuccessfully = false;
				}
			} else {
				remoteDecryptedSuccessfully = false;
			}
		}

		if (isEditingThisNote && !remoteDecryptedSuccessfully) {
			console.warn("Skipping live update/merge for currently editing encrypted note because decryption failed or password was missing.");
			return false;
		}

		if (isEditingThisNote && hasUserMadeChanges && isRemoteNewer) {
			// *** 3-Way Merge Logic ***
			if (typeof diff_match_patch === 'undefined') {
				console.error('diff_match_patch library not loaded. Skipping 3-way merge.');
				this.showToast({ variant: 'error', title: 'Merge Error', description: 'Could not perform 3-way merge. Library not loaded.' });
				return false; // Or handle fallback appropriately
			}

			this.showToast({
				title: 'Merge Conflict',
				description: 'Automatic 3-way merge initiated.',
				duration: 5000
			});

			const dmp = new diff_match_patch();
			const baseText = this.noteEditorBaseContent;
			const localText = localContent;
			const remoteText = finalRemoteContent; // Use decrypted remote content

			// Create a patch from BASE to LOCAL (user's changes)
			const patch = dmp.patch_make(baseText, localText);

			// Apply the patch to the REMOTE version
			const [mergedText, results] = dmp.patch_apply(patch, remoteText);

			let finalContent = mergedText;

			// Check if any part of the merge failed
			if (results.some(r => !r)) {
				finalContent += [
					'--- MERGE CONFLICT ---',
					'Your changes could not be fully merged with a newer version from the server. Please review the note above.',
					'--- END CONFLICT ---',
				].join('\n');
				this.showToast({ variant: 'error', title: 'Merge Conflict', description: 'Could not fully merge changes. Please review the note.' });
			}

			// Update editor
			if (window.easyMDEInstance) {
				window.easyMDEInstance.value(finalContent);
			}
			this.noteEditorContent = finalContent;
			this.noteEditorBaseContent = finalContent; // The new base is the merged content

			// Re-encrypt the merged content before writing to DB!
			let dbContent = finalContent;
			if (remoteNote.isEncrypted) {
				dbContent = await _GLOBAL.encrypt(finalContent, this.currentNotePassword);
			}

			const updatedNote = { ...remoteNote, content: dbContent, updatedAt: new Date().toISOString() };
			await updateNoteDB(updatedNote);
			this.updateNotesCache();

			this.showToast({ quiet: true, title: 'Merge Successful', description: 'Your changes have been merged with a newer version.' });

			return updatedNote; // Return the merged note
		}

		// Fallback to original behavior if no merge is needed
		if (!localNote || new Date(remoteNote.updatedAt) > new Date(localNote.updatedAt)) {
			if (typeof remoteNote.content === 'undefined') {
				console.warn(`Downloaded note ${remoteNote.id} from server has no content. Skipping.`);
				return false;
			}

			await updateNoteDB(remoteNote);
			this.updateNotesCache();

			// If the user is currently editing this note, refresh their editor with the new content
			if (isEditingThisNote) {
				if (window.easyMDEInstance) {
					window.easyMDEInstance.value(finalRemoteContent); // Use decrypted remote content
				}
				this.noteEditorContent = finalRemoteContent;
				this.noteEditorBaseContent = finalRemoteContent; // Update base to prevent false conflicts
				this.showToast({ quiet: true, title: 'Note Updated', description: 'A newer version was loaded into the editor.' });
			}

			return remoteNote;
		}

		return false;
	},

	async checkActiveNoteForRemoteUpdate() {
		// Live sync for the currently open note: poll S3 (download-only) so multiple
		// devices editing the same note stay near-realtime and never autosave stale content.
		if (!this.liveSyncEnabled) return;
		if (!this.editingNoteId || !this.noteEditorNoteId || this.noteEditorNoteId === 'new') return;
		if (document.visibilityState !== 'visible') return;
		if (!navigator.onLine) return;
		if (this.isSyncing || this.liveSyncInFlight) return;

		this.liveSyncInFlight = true;
		try {
			const id = this.noteEditorNoteId;
			const localNote = await this.getNote(id);
			if (!localNote) return;

			const userId = this.user ? this.user.id : null;
			const storedData = await getEncryptedSettingsDB();
			const encryptedSettings = storedData ? storedData.encryptedSettings : null;
			if (!encryptedSettings || !userId) return;

			const credentials = await decryptSettings(encryptedSettings, userId);
			if (!credentials?.secretAccessKey) return; // S3-first: no fallback to other providers here

			const remoteMeta = await _GLOBAL.getNoteMetadataFromS3(localNote, credentials);
			if (!remoteMeta?.lastModified) return;

			if (new Date(remoteMeta.lastModified) <= new Date(localNote.updatedAt)) return;

			const remoteNote = await _GLOBAL.downloadNoteFromS3(localNote, credentials);
			if (!remoteNote?.content) return;

			console.log(`Live sync: remote update found for note ${id}, merging...`);
			await this.mergeRemoteNote(remoteNote);
		} catch (error) {
			// Silent by design: poll failures (network, S3 errors) shouldn't bother the user.
			console.warn('Live note sync check failed:', error?.message || error);
		} finally {
			this.liveSyncInFlight = false;
		}
	},

	async syncNotes(isSilent = false, iterator = 0, notes = null, force = false) {
		if (this.isSyncing) {
			return;
		}

		// Force offline-first: skip if navigator reports offline, unless it's a silent background sync.
		if (!navigator.onLine && !isSilent) {
			console.log('Sync skipped: Browser is offline.');
			this.showToast({ title: 'Offline', description: 'You are currently offline. Sync will resume when online.', quiet: true });
			return;
		} else if (!navigator.onLine) {
			return; // Don't even try if offline and silent
		}
		
		let effectiveNotes = notes;
		let effectiveDeletedIds = this.deletedNoteIds;

		// Merge fast S3 startup results into this sync if they arrived after app open.
		if (this.fastS3Notes && this.fastS3Notes.length) {
			const existingIds = new Set(effectiveNotes?.map((n) => n.id) || []);
			const freshFromFastPath = this.fastS3Notes.filter((n) => !existingIds.has(n.id));
			if (freshFromFastPath.length) {
				effectiveNotes = effectiveNotes
					? [...effectiveNotes, ...freshFromFastPath]
					: [...freshFromFastPath];
			}
			this.fastS3Notes = [];
		}

		// Optimization 1: When editing, only sync the edited note
		if (this.editingNoteId) {
			// If full sync requested, restrict to editing note
			if (!effectiveNotes) {
				const editingNote = this.notes.find(n => n.id === this.editingNoteId);
				if (editingNote) {
					effectiveNotes = [editingNote];
				} else {
					// Editing a new note that isn't saved yet or not found.
					// Skip sync to avoid noise.
					if (isSilent) return;
				}
			}
			// ALWAYS suppress global deletions while editing to ensure "only this note is sync"
			effectiveDeletedIds = [];
		}

		// Optimization 2: Auto-sync skip if hash matches
		let startHash = null;
		const calculateStateHash = async () => {
			try {
			const notesState = this.notes.map(n => ({
				id: n.id,
				updatedAt: n.updatedAt,
				title: n.title,
				tags: n.tags
			}));
			const stateString = JSON.stringify({ notes: notesState, deleted: this.deletedNoteIds });
				return await calculateHash(stateString);
			} catch (e) {
				console.warn('Hash calculation failed', e);
				return null;
			}
		};

		if (!effectiveNotes && !force) {
			startHash = await calculateStateHash();
			if (this.lastSyncHash && startHash && startHash === this.lastSyncHash) {
				console.log('Skipping sync: No changes detected.');
				return;
			}
		}

		this.isSyncing = 'Syncing notes...';
		// this.syncStatusMessage = 'Syncing notes...';
		const userId = this.user ? this.user.id : null;

		try {
			const storedData = await getEncryptedSettingsDB(); // Get from IndexedDB
			const encryptedSettings = storedData ? storedData.encryptedSettings : null;

			if (!encryptedSettings) {
				isSilent = true;
				throw new Error('S3 credentials not found in IndexedDB.');
			}

			const credentials = await decryptSettings(encryptedSettings, userId);

			const gitCredentials = {
				repoUrl: this.gitRepoUrl,
				branch: this.gitBranch,
				username: this.gitUsername,
				token: this.gitToken,
				corsProxy: this.gitCorsProxy,
				email: this.gitEmail
			};

			// Live per-provider sync progress: light up status icons as each phase completes,
			// rather than only after the entire sync finishes. Only touches notes currently
			// on screen, and skips already-ok providers, to keep interaction snappy.
			const handleSyncProgress = async (progress) => {
				const enabledProviders = this.syncProviders();
				if (progress.type === 'provider-listed') {
					if (!progress.failed && enabledProviders.includes(progress.provider)) {
						this.markProviderStatus(progress.provider, 'ok', null);
					}
				} else if (progress.type === 'list-done') {
					for (const p of enabledProviders) {
						if (!progress.failedProviders?.[p]) {
							this.markProviderStatus(p, 'ok', null);
						}
					}
				} else if (progress.type === 'uploaded') {
					for (const p of enabledProviders) {
						if (!progress.failedProviders?.[p]) this.markProviderStatus(p, 'ok', progress.uploadedNoteIds || []);
					}
				} else if (progress.type === 'downloaded') {
					for (const p of enabledProviders) {
						if (!progress.failedProviders?.[p]) this.markProviderStatus(p, 'ok', progress.downloadedNoteIds || []);
					}
				}
			};

			const sentDeletedIds = [...effectiveDeletedIds];
			const result = await synchronize({
				notes: effectiveNotes,
				deletedNoteIds: effectiveDeletedIds,
				isSilent,
				credentials,
				nostrPrivateKey: this.nostrPrivateKey,
				nostrRelays: this.nostrRelays,
				gdriveStore: this.gdriveStore,
				lastSync: this.lastSync,
				gitCredentials,
				onProgress: handleSyncProgress
			});

			if (result.success) {
				// Handle downloaded notes and remote deletions
				let downloadedCount = 0;
				for (const remoteNote of result.updatedNotes || []) {
					if (await this.mergeRemoteNote(remoteNote)) {
						downloadedCount++;
					}
					// Yield to the event loop so many downloads don't starve the UI
					await new Promise(resolve => setTimeout(resolve, 0));
				}

				const notesToDeleteLocally = result.notesToDeleteLocally || [];
				for (const noteIdToDelete of notesToDeleteLocally) {
					await deleteNoteDB(noteIdToDelete);
				}

				// Mark notes as syncing (blue icon)
				for (const note of effectiveNotes || []) {
					if (note.id && !this.noteSyncStatus[note.id]) {
						this.noteSyncStatus[note.id] = { status: 'syncing', updatedAt: new Date().toISOString() };
					}
				}

						// Handle deletedNoteIds queue
				if (result.effectiveDeletedNoteIds) {
					// Keep ids this sync did not know about: deleted while it ran, or held back while editing
					const unsentDeletedIds = this.deletedNoteIds.filter(id => !sentDeletedIds.includes(id));
					this.deletedNoteIds = [...new Set([...result.effectiveDeletedNoteIds, ...unsentDeletedIds])];

					if (this.deletedNoteIds.length > 0) {
						localStorage.setItem('feathernote-deleted-note-ids', JSON.stringify(this.deletedNoteIds));
					} else {
						localStorage.removeItem('feathernote-deleted-note-ids');
					}
				}

				// Refresh notes from DB only when remote changes actually landed (avoids full re-render on idle sync)
				if (downloadedCount > 0 || notesToDeleteLocally.length > 0) {
					await this.fetchNotes();
				}
				await this.updateNotesCache();

				// Update sync status for notes
				for (const note of result.updatedNotes || []) {
					if (this.noteSyncStatus[note.id]) {
						this.noteSyncStatus[note.id] = { status: 'ok', updatedAt: new Date().toISOString() };
					}
				}
				for (const noteId of result.uploadedNoteIds || []) {
					if (!this.noteSyncStatus[noteId]) {
						this.noteSyncStatus[noteId] = { status: 'ok', updatedAt: new Date().toISOString() };
					}
				}

				const failedProviders = Object.keys(result.failedProviders || {}).filter(p => result.failedProviders[p]);
				const failedNames = failedProviders.map(p => this.getProviderName(p)).join(', ');
				for (const p of failedProviders) {
					if (this.syncProviders().includes(p)) this.markProviderStatus(p, 'error', null);
				}

				// Notes older than lastSync show as synced, so only move it when every provider worked
				if (!failedNames) {
					this.lastSync = new Date().toISOString();
					localStorage.setItem('feathernote-lastSync', this.lastSync);
				}

				// Update hash if it was a full sync
				if (failedNames) {
					this.lastSyncHash = null; // so the next sync tries again instead of skipping
				} else if (!effectiveNotes) {
					this.lastSyncHash = await calculateStateHash();
				}

				// After notes are synced, sync images
				let isImageSyncComplete = true;
				if (encryptedSettings) {
					const imageSyncResult = await synchronizeImages({encryptedSettings, userId, nostrPrivateKey: this.isNostrActive() ? this.nostrPrivateKey : null, nostrRelays: this.nostrRelays, gdriveStore: this.gdriveStore});
					if (imageSyncResult.success) {
						const { uploadedImageCount, downloadedImageCount, deletedOrphanCount, failedImageCount, localOnlyImageCount } = imageSyncResult;
						if (failedImageCount > 0) {
							isImageSyncComplete = false;
							this.lastSyncHash = null; // so the next sync tries these images again
							if (!isSilent) this.showToast({ variant: 'error', title: 'Incomplete Image Sync', description: `${failedImageCount} image(s) could not be synced. The next sync will try again.` });
						}
						if (!isSilent && localOnlyImageCount > 0) {
							this.showToast({ title: 'Images Not Backed Up', description: `${localOnlyImageCount} image(s) are only on this device. Connect Google Drive or set up S3 to back them up.` });
						}
						if (!isSilent && (uploadedImageCount > 0 || downloadedImageCount > 0 || deletedOrphanCount > 0)) {
							let description = `${uploadedImageCount} uploaded, ${downloadedImageCount} downloaded.`;
							if (deletedOrphanCount > 0) {
								description += ` ${deletedOrphanCount} orphaned images deleted.`;
							}
							this.showToast({
								quiet: true,
								title: 'Image Sync Complete',
								description,
							});
						}
					} else {
						isImageSyncComplete = false;
						this.lastSyncHash = null;
						if (!isSilent) {
							this.showToast({
								title: 'Image Sync Failed',
								description: imageSyncResult.error,
								variant: 'error',
							});
						}
					}
				} else {
					console.log('syncNotes: S3 not configured or userId missing, skipping image sync.');
				}

				if (!isSilent && failedNames) {
					this.showToast({ variant: 'error', title: 'Incomplete Sync', description: `Could not fully sync with: ${failedNames}. Your notes are safe on this device, and the next sync will try again.` });
				} else if (!isSilent && isImageSyncComplete) {
					let syncDescription = `Synced: ${result.uploadedCount || 0} up, ${downloadedCount} down, ${result.deletedCount || 0} rm.`;
					this.showToast({ title: 'Sync Successful', description: syncDescription });
				}
			} else {
				throw new Error(result.error || 'Server responded with an error.');
			}
		} catch (error) {
			if (!isSilent) {
				let errorMessage = 'An unknown error occurred.';
				let errorTitle = 'Incomplete Sync';
				let quiet = false;

				if (error instanceof TypeError) {
					errorTitle = 'Network Error';
					errorMessage = `Could not connect to the server. Please check your internet connection or server status. This could also be a CORS issue.`;
				} else if (error instanceof Error) {
					quiet = true;
					errorMessage = error.message;
				}

				this.showToast({
					quiet,
					title: errorTitle,
					description: errorMessage,
					duration: 5e3,
				});
			}
		} finally {
			this.isSyncing = false;
			// this.syncStatusMessage = '';
		}
	},

	async processSharedContent() {
		// 1. Check for URL parameters (fallback if SW not active or for bookmarklet)
		const params = new URLSearchParams(window.location.search);
		const sharedTitle = params.get('title');
		const rawSharedUrl = params.get('url') || params.get('text')?.match(/https?:\/\/[^\s]+/)?.[0];
		const sharedText = params.get('text');

		if (params.get('title') || rawSharedUrl || sharedText) {
			const TITLE_SHARED = 'Shared Inbox';
			// Follow shorteners/redirects so the inbox stores (and dedupes on) the real destination.
			const sharedUrl = await resolveShareUrl(rawSharedUrl);
			let newItem = '- [ ] ';
			if (sharedTitle && sharedUrl) {
				newItem += `[${sharedTitle}](${sharedUrl})`;
			} else if (sharedTitle) {
				newItem += sharedTitle;
			} else if (sharedUrl) {
				newItem += `[${sharedUrl}](${sharedUrl})`;
			}

			if (sharedText) {
				let text = sharedText;
				if (text.trim().includes('\n')) {
					text = '\n```\n' + text + '\n```\n';
				}
				if (sharedTitle || sharedUrl) {
					newItem += ` > ${text}`;
				} else {
					newItem += text;
				}
			}

			if (newItem !== '- [ ] ') {
				newItem += getShareHostTag(sharedUrl);
				let inboxNoteId = await getMetaDB('shared_inbox_id');
				let inboxNote = inboxNoteId ? await getNoteDB(inboxNoteId) : null;
				if (!inboxNote) {
					inboxNote = await getNoteByTitleDB(TITLE_SHARED);
				}

				if (inboxNote) {
					inboxNote.content = prependInboxLine(inboxNote.content, newItem);
					inboxNote.updatedAt = new Date().toISOString();
					await this.updateNote(inboxNote.id, { content: inboxNote.content }, true);
					if (inboxNote.id !== inboxNoteId) {
						await setMetaDB('shared_inbox_id', inboxNote.id);
					}
				} else {
					const newNote = await this.addNote(TITLE_SHARED, newItem, null, ['shared', 'inbox']);
					if (newNote) await setMetaDB('shared_inbox_id', newNote.id);
				}

				// Clean up URL without reloading
				const newUrl = window.location.origin + window.location.pathname + window.location.hash;
				window.history.replaceState({}, document.title, newUrl);
				
				this.showToast({ title: 'Shared Content Imported', description: 'Item added to Shared Inbox.' });
				await this.fetchNotes();
			}
		}

		// 2. Check for items in the shared-content object store (PWA share target API)
		await navigator.locks.request('shared-content-lock', async lock => {
			try {
				const sharedItems = await getSharedContentDB();

				if (sharedItems.length > 0) {
					console.dir({sharedItems});
					for (const item of sharedItems) {
						await this.addNote(item.title || ('Share ' + new Date().toString().substr(0, 21)), item.content, null, item.tags);
					}

					await clearSharedContentDB();

					this.showToast({
						title: 'Shared Content Imported',
						description: `${sharedItems.length} item(s) have been added to your notes.`,
					});

					await this.fetchNotes();
					this.syncNotes(true);
				}
			} catch (error) {
				console.error('Failed to process shared content', error);
				this.showToast({ variant: 'error', title: 'Error', description: 'Could not import shared content.' });
			}
		});
	},

	/** When the service worker handles a PWA share, it saves to the Shared Inbox in IndexedDB
	 * and then posts a SHARE_RECEIVED message to all open clients. Listen for it so the app
	 * refreshes the Shared Inbox note immediately without requiring a manual reload.
	 */
	listenForShareNotifications() {
		if (!('serviceWorker' in navigator)) return;
		navigator.serviceWorker.addEventListener('message', async (event) => {
			if (event.data && event.data.action === 'SHARE_RECEIVED') {
				console.log('App: Share received from SW, refreshing Shared Inbox...');
				await this.fetchNotes();
				this.showToast({ title: 'Shared Content Imported', description: 'Item added to Shared Inbox.' });
			}
		});
	},

	async loadExcalidrawResources() {
		if (window.ExcalidrawLib) return;

		this.showToast({ title: 'Loading...', description: 'Downloading Excalidraw resources...' });

		// Load CSS
		const link = document.createElement('link');
		link.rel = 'stylesheet';
		link.href = 'https://esm.sh/@excalidraw/excalidraw@0.18.0/dist/dev/index.css';
		document.head.appendChild(link);

		window.EXCALIDRAW_ASSET_PATH = "https://esm.sh/@excalidraw/excalidraw@0.18.0/dist/prod/";

		try {
			const [ExcalidrawLib, React, ReactDOM] = await Promise.all([
				import('https://esm.sh/@excalidraw/excalidraw@0.18.0/dist/dev/index.js?external=react,react-dom'),
				import('https://esm.sh/react@18.0.0'),
				import('https://esm.sh/react-dom@18.0.0')
			]);

			window.ExcalidrawLib = ExcalidrawLib;
			window.React = React.default || React;
			window.ReactDOM = ReactDOM.default || ReactDOM;

			this.showToast({ quiet: true, title: 'Loaded', description: 'Excalidraw ready.' });

		} catch (e) {
			console.error("Excalidraw load error:", e);
			this.showToast({ variant: 'error', title: 'Load Failed', description: 'Could not load Excalidraw.' });
			throw e;
		}
	},

	async prepareEasyMDE(id, options={}) {
		// DEPRECATED: loading everything here before showing the editor; see ensureEasyMDE(), ensurePreviewLibs() and ensureMermaid() in helpers.js
		if (!window.EasyMDE) {
			this.easyMDEIniting = true;
			try {
				await ensureEasyMDE();
			} catch (e) {
				console.error('Failed to load editor resources', e);
				this.easyMDEIniting = false;
				this.showToast({ variant: 'error', title: 'Error', description: 'Failed to load editor resources. Check your connection.' });
				return;
			}
		}

		if (!document.getElementById('note-content')) { // closed while the editor was loading
			this.easyMDEIniting = false;
			return;
		}

		this.noteEditorVisible = false;
		this.easyMDEIniting = true;
		try {
			window.easyMDEInstance = window.easyMDEInstance || new EasyMDE({
				element: document.getElementById('note-content'),
				unorderedListStyle: "-",
				// DEPRECATED: lineNumbers: true; temporarily hide the gutter on Android to test native selection.
				lineNumbers: !IS_ANDROID,
				lineWrapping: true,
				promptURLs: true,
				spellChecker: false,
				nativeSpellcheck: false,
				autoDownloadFontAwesome: false, // Font Awesome is vendored in /libs; the auto-download hit maxcdn and failed offline
				minHeight: "500px",
				maxHeight: "70dvh", // bounded height makes CodeMirror scroll inside itself and render only visible lines; unbounded, a 200 KB note rendered every line
				showIcons: ["code", "table"],
				// EasyMDE rescans the whole HTML once per link to add target="_blank"; doing it here in one pass leaves it nothing to replace
				renderingConfig: { sanitizerFunction: addBlankTargetToLinks },
				status: ["autosave", "lines", { className: "words", defaultValue: scheduleWordCount, onUpdate: scheduleWordCount }, "cursor"],
				// Autosave to IndexedDB is handled by autosaveCurrentNote(); EasyMDE's copy wrote the whole note to localStorage on every pause and never cleaned up
				autosave: {
					enabled: false,
					uniqueId: [id, Date.now()].join('-'),
					delay: 1000,
					submit_delay: 5000,
					timeFormat: {
						locale: 'en-US',
						format: {
							year: 'numeric',
							month: 'short',
							day: '2-digit',
							hour: '2-digit',
							minute: '2-digit',
						},
					},
					text: "Autosaved: "
				},
				// forceSync: true,
				previewRender: function(plainText, previewEl) {
					const renderPreview = (text) => {
						// Without the preview libs (still loading, or offline) fall back to EasyMDE's own renderer
						let html = needsPreviewLibs(text) && window.marked?.initedKatex
								? marked.parse(text)
								: window.easyMDEInstance.markdown(text);
						html = html.replace(/disabled\=\"\"\s+type\=\"checkbox\"\>/g, 'type="checkbox">');
						return html;
					};

					const activatePreview = () => {
						previewEl.querySelectorAll('input').forEach(x => x.addEventListener('change', easyMDEcheckboxChange));
						const diagrams = previewEl.querySelectorAll('pre code.language-mermaid');
						if (!diagrams.length) return;
						ensureMermaid()
							.then(() => mermaid.run({ nodes: diagrams }))
							.catch(e => console.warn('Mermaid diagram not rendered:', e));
					};
					const renderInto = () => {
						if (!previewEl.isConnected) return;
						_previewText = plainText;
						previewEl.innerHTML = renderPreview(plainText);
						activatePreview();
					};

					clearTimeout(_previewTimer);

					// Side-by-side calls this on every editor update, scrolling included. EasyMDE adds the active class
					// just after the first render, so opening a preview always renders right away. null keeps the current HTML.
					if (previewEl.classList.contains('editor-preview-active-side')) {
						if (plainText === _previewText) return null;
						if (plainText.length > PREVIEW_DEBOUNCE_THRESHOLD) {
							_previewTimer = setTimeout(renderInto, PREVIEW_DEBOUNCE_MS);
							return null;
						}
					}

					// DEPRECATED: this debounce never ran (its timer was only set inside this branch) and it targeted the wrong pane when both existed
					// if (plainText.length > PREVIEW_DEBOUNCE_THRESHOLD && typeof window.__previewDebounceTimer !== 'undefined' && window.__previewDebounceCached !== undefined) {
					// 	// Return last cached render immediately, re-render on pause
					// 	clearTimeout(window.__previewDebounceTimer);
					// 	window.__previewDebounceTimer = setTimeout(() => {
					// 		const previewEl = document.querySelector('.EasyMDEContainer .editor-preview');
					// 		if (previewEl) {
					// 			window.__previewDebounceTimer = undefined;
					// 			window.__previewDebounceCached = renderPreview(plainText);
					// 			previewEl.innerHTML = window.__previewDebounceCached;
					// 			document.querySelectorAll(easyMDEqueryPreviewCheckbox).forEach(x => {
					// 				x.addEventListener('change', easyMDEcheckboxChange);
					// 			});
					// 			if (window.mermaid) {
					// 				mermaid.run({ nodes: previewEl.querySelectorAll('pre code.language-mermaid') });
					// 			}
					// 		}
					// 	}, 200);
					// 	return window.__previewDebounceCached;
					// }

					_previewText = plainText;
					if (needsPreviewLibs(plainText) && !window.marked?.initedKatex) {
						ensurePreviewLibs()
							.then(() => plainText === _previewText && renderInto())
							.catch(e => console.warn('Preview libraries unavailable:', e));
					}
					setTimeout(activatePreview, 100);
					return renderPreview(plainText);
				},
				syncSideBySidePreviewScroll: false,
				previewImagesInEditor: true, // Disable live preview in editor to test compatibility with Service Worker
				uploadImage: false,
				// Chrome Android only lets keyboards (Gboard) insert images into contenteditable, not textarea.
				inputStyle: "contenteditable",
				toolbar: [
					{
						name: "Save",
						action: function(editor){
							Alpine.$data(document.querySelector('body'))?.saveNote(true);
						},
						className: "fa fa-save",
						title: "Save",
					},{
						name: "Delete",
						action: function(editor){
							Alpine.$data(document.querySelector('body'))?.deleteNote(window.easyMDEInstance?.uniqueId || id);
						},
						className: "fa fa-trash-o",
						title: "Delete",
					},{
						name: "share",
						action: function(editor){
							Alpine.$data(document.querySelector('body'))?.shareNote();
						},
						className: "fa fa-share-square-o",
						title: "Share",
					},{
						name: "gist",
						action: function(editor){
							Alpine.$data(document.querySelector('body'))?.shareToGist();
						},
						className: "fa fa-github",
						title: "Share to GitHub Gist",
					},{
						name: "Encrypt",
						action: function(editor){
							Alpine.$data(document.querySelector('body'))?.toggleNoteEncryption();
						},
						className: "fa fa-unlock-alt",
						title: "Encrypt / Decrypt Note",
					},{
						name: "split-inbox",
						action: function(editor){
							Alpine.$data(document.querySelector('body'))?.handleSplitSharedInbox();
						},
						className: "fa fa-scissors split-inbox hidden",
						title: "Split Shared Inbox into notes",
					},
					"|",
					"bold", "italic", "heading",
					"quote", "unordered-list", "ordered-list", "|",
					"link", "image",
					{
						name: "paste-image",
						action: function(editor){
							Alpine.$data(document.querySelector('body'))?.handlePasteImageFromClipboard(editor.codemirror);
						},
						className: "fa fa-clipboard",
						title: "Paste image from clipboard",
					},{
						name: "upload-image",
						action: function(editor){
							Alpine.$data(document.querySelector('body'))?.handleInsertImageFromFile(editor.codemirror);
						},
						className: "fa fa-picture-o",
						title: "Insert image from file",
					},
					{
						name: "image",
						action: async function(editor) {
							const app = Alpine.$data(document.querySelector('body'));
							if (!window.ExcalidrawLib) {
								try {
									await app.loadExcalidrawResources();
								} catch (e) {
									return; // Stop if load failed
								}
							}

							if (!window.ExcalidrawLib || !window.React || !window.ReactDOM) {
								const excalidrawWindow = window.open("https://excalidraw.com", "_blank");

								const checkWindowClosed = setInterval(() => {
									if (excalidrawWindow.closed) {
										clearInterval(checkWindowClosed);
										const shareLink = prompt("Please paste the Excalidraw share link here:");
										if (shareLink) {
											const cm = editor.codemirror;
											cm.replaceSelection(`\n![Drawing](${shareLink})\n`);
										}
									}
								});

								return;
							}

							const excalidrawModal = document.getElementById('excalidraw-modal');
							excalidrawModal.style.display = 'flex';

							const excalidrawContainer = document.getElementById('excalidraw-container');
							let excalidrawAPI;

							const excalidrawComponent = React.createElement(window.ExcalidrawLib.Excalidraw, {
								excalidrawAPI: (api) => excalidrawAPI = api,
								onChange: (elements, state) => {
									console.log(elements, state);
								}
							});

							ReactDOM.render(excalidrawComponent, excalidrawContainer);

							const saveButton = document.createElement('button');
							saveButton.innerHTML = 'Save';
							saveButton.className = 'absolute top-2 right-2 bg-purple-500 text-white px-4 py-2 rounded';
							saveButton.onclick = async () => {
								if (!excalidrawAPI) return;

								try {
									const blob = await window.ExcalidrawLib.exportToBlob({
										elements: excalidrawAPI.getSceneElements(),
										appState: excalidrawAPI.getAppState(),
										mimeType: 'image/png',
									});

									if (!blob) {
										console.error("Excalidraw export returned an empty blob.");
										alert("Could not save drawing: export failed.");
										return;
									}

									const imageId = generateUniqueId();
									const imageRecord = { id: imageId, blob: blob, synced: false };

									await addImageDB(imageRecord);
									const markdown = `\n![Drawing](/images/${imageId})\n`;
									const cm = editor.codemirror;
									cm.replaceSelection(markdown);
									this.saveNote(true);

								} catch (err) {
									console.error("Failed to save drawing to IndexedDB", err);
									alert("Could not save drawing to the database.");
								} finally {
									ReactDOM.unmountComponentAtNode(excalidrawContainer);
									excalidrawModal.style.display = 'none';
									excalidrawContainer.innerHTML = '';
								}
							};

							const cancelButton = document.createElement('button');
							cancelButton.innerHTML = 'Cancel';
							cancelButton.className = 'absolute top-2 right-20 bg-red-500 text-white px-4 py-2 rounded';
							cancelButton.onclick = () => {
								ReactDOM.unmountComponentAtNode(excalidrawContainer);
								excalidrawModal.style.display = 'none';
								excalidrawContainer.innerHTML = '';
							};

							excalidrawContainer.appendChild(saveButton);
							excalidrawContainer.appendChild(cancelButton);
						},
						className: "fa fa-paint-brush",
						title: "Excalidraw",
					},
					"code", "table",
					{
						name: "word-wrap",
						action: function(editor){
							const cm = editor.codemirror;
							cm.setOption("lineWrapping", !cm.getOption("lineWrapping"));
						},
						className: "fa fa-text-width",
						title: "Word Wrap",
					},
					{
						name: "del-cur-line",
						action: function deleteCurrentLine(editor){
							const cm = editor.codemirror;
							let cursor = cm.getCursor();
							let line = cursor.line;
							let from = {line: line, ch: 0};
							let to = {line: line + 1, ch: 0}; // Deletes the current line and the newline character

							// Handle the last line of the document
							if (line === cm.lastLine()) {
								from = {line: line - 1, ch: cm.getLine(line - 1).length};
								to = {line: line, ch: cm.getLine(line).length};
							}

							cm.replaceRange("", from, to);
						},
						className: "fa fa-strikethrough",
						title: "Delete Current Line",
					}, "|",
					"preview", "side-by-side", "fullscreen", "|",
					{
						name: "clip",
						action: function(editor){
							Alpine.$data(document.querySelector('body'))?.clipNoteContent(window.easyMDEInstance?.uniqueId || id);
						},
						className: "fa fa-paperclip",
						title: "Clip Content",
					},{
						name: "auto-tags",
						action: function(editor){
							Alpine.$data(document.querySelector('body'))?.extractTagsWithAI();
						},
						className: "fa fa-tags",
						title: "Auto-Tags with AI",
					},{
						name: "summarize",
						action: function(editor){
							Alpine.$data(document.querySelector('body'))?.summarizeWithAI();
						},
						className: "fa fa-pencil",
						title: "Summarize with AI",
					},{
						name: "improve",
						action: function(editor){
							Alpine.$data(document.querySelector('body'))?.improveWithAI();
						},
						className: "fa fa-lightbulb-o",
						title: "Improve with AI",
					},
					"|", "undo", "redo",
					"|", "guide",
				]
			});
			window.easyMDEInstance.uniqueId = id;

			const cm = window.easyMDEInstance.codemirror;
			deferLongLineReads(cm, cm.getWrapperElement().closest('.EasyMDEContainer'));

			// Fix for mobile: when select all + backspace is pressed, clear the editor
			// Mobile browsers don't always properly handle backspace when all text is selected
			cm?.on('keydown', (cmInstance, event) => {
				if (event.key === 'Backspace' || event.key === 'Delete') {
					const selection = cmInstance.getSelection();
					const docLength = cmInstance.getValue().length;
					// If all content is selected (or most of it), clear the editor
					if (selection && docLength > 0 && selection.length >= (docLength - 1)) {
						event.preventDefault();
						cmInstance.setValue('');
						cmInstance.setCursor({line: 0, ch: 0});
						return false; // Prevent default backspace behavior
					}
				}
				return true;
			});

			cm?.on('paste', (cmInstance, event) => {
				const items = (event.clipboardData || event.originalEvent.clipboardData).items;
				let textItem = null;
				let imageItem = null;

				// Separate items
				for (let i = 0; i < items.length; i++) {
					if (items[i].kind === 'string' && items[i].type === 'text/plain') {
						textItem = items[i];
					}
					if (items[i].kind === 'file' && items[i].type.startsWith('image/')) {
						imageItem = items[i];
					}
				}

				// Handle images first
				if (imageItem) {
					event.preventDefault();
					this.insertImageBlob(cm, imageItem.getAsFile());
					return;
				}

				// Handle text, potentially a URL
				if (textItem) {
					event.preventDefault(); // Prevent default paste to handle it async
					textItem.getAsString(async (pastedString) => {
						const urlRegex = /^(https?:\/\/[^\s]+)$/;
						let urlToParse = pastedString.trim();

						if (urlToParse.length < 2083 && urlRegex.test(urlToParse)) {
							urlToParse = removeTrackingParams(urlToParse);

							if (false && confirm('Extracting the web content?')) {
								document.body.style.cursor = 'wait';
								let html;
								try {
									let article = await this.extractArticle(urlToParse);

									if (article && article.content) {
										const content = `[${article.title || urlToParse}](${urlToParse})\n\n${article.textContent.trim()}\n\n${article.lead_image_url ? `![](${article.lead_image_url})\n\n` : ''}`;

										cm.replaceSelection(content);
									} else {
										throw new Error("Readability could not parse the article.");
									}

								} catch (error) {
									console.error('Content extraction failed:', error);
									alert(`Could not extract content: ${error.message}. Pasting URL instead.`);
									cm.replaceSelection(pastedString); // Fallback to pasting the original string
								} finally {
									document.body.style.cursor = 'default';
								}
							} else {
								// User cancelled confirm dialog
								cm.replaceSelection(pastedString);
							}
						} else {
							// Not a URL, just a normal paste
							cm.replaceSelection(pastedString);
						}
					});
				}
			});

			cm?.on('mousedown', (cmInstance, event) => {
				if ((event.ctrlKey || event.metaKey) && event.button === 0) { // Ctrl/Cmd + Left Click
					const target = event.target;
					if (target.tagName === 'SPAN' && target.classList.contains('cm-link')) {
						event.preventDefault();
						const url = target.innerText;
						try {
							// Use the URL constructor for robust validation
							new URL(url);
							window.open(url, '_blank');
						} catch (e) {
							console.error("Invalid URL:", url);
						}
					}
				}
			});

			this.$nextTick(() => (new URLSearchParams(location.search).get('preview') == 'true')
				&& (!window.easyMDEInstance.isPreviewActive() || !document.querySelector('.EasyMDEContainer .editor-preview-active'))
				&& window.easyMDEInstance?.togglePreview?.()
			);

			this.$nextTick(() => {
				this.updatePadlockIcon();
				this.updateSplitInboxButton();
			});

			this.noteEditorVisible = false;
			this.easyMDEIniting = false;
			runWhenIdle(() => ensurePreviewLibs().catch(() => {})); // so the first preview or share does not wait
		} catch (ex) {
			this.isEditorLibLoaded = false; // show the plain textarea again
			this.easyMDEIniting = false;
			this.noteEditorVisible = true;
			this.showToast({ variant: 'error', title: 'Error', description: 'EasyMDE is not supported' });
		}
	},

	// Insert an image blob into the editor: dataURL placeholder first, then swap to /images/<id> once stored.
	insertImageBlob(cm, blob) {
		if (!cm || !blob) return;

		const reader = new FileReader();
		reader.onload = (e) => {
			const dataUrl = e.target.result;
			const imageId = generateUniqueId('img');

			// 1. Insert placeholder with dataURL for immediate feedback
			cm.replaceSelection(`\n![Image](${dataUrl})\n`);

			// 2. Background: Save to DB and then swap dataURL for local path
			addImageDB({ id: imageId, blob, synced: false }).then(() => {
				const cursor = cm.getCursor();
				const content = cm.getValue();
				if (content.includes(dataUrl)) {
					cm.setValue(content.replace(dataUrl, `/images/${imageId}`));
					cm.setCursor(cursor);
				}
				this.saveNote(true);
			}).catch(err => {
				console.error("Failed to save image to IndexedDB", err);
				this.showToast({ variant: 'error', title: 'Image Save Failed', description: 'Could not save the pasted image locally.' });
			});
		};
		reader.readAsDataURL(blob);
	},

	// Shared Inbox: move every task line into its own note, tagged "shared" + its inline #tags (e.g. #youtube.com).
	// Duplicates are dropped, and links are re-resolved (shorteners → destination) before splitting.
	async handleSplitSharedInbox() {
		const cm = window.easyMDEInstance?.codemirror;
		if (!cm || !isSharedInboxNote({ title: this.noteEditorTitle })) return;

		const items = parseInboxItems(cm.getValue().split('\n'));
		// Always open the dialog (it explains an empty inbox): toasts only flash in the status line.
		// Ask which items to split: all, or only the unchecked ones (see the Split Inbox modal in index.html).
		const uncheckedCount = items.filter(item => !_isCheckedLine(item.lines[0])).length;
		window.dispatchEvent(new CustomEvent('open-split-modal', { detail: { allCount: items.length, uncheckedCount } }));
	},

	// Split the chosen inbox items (multi-line) into notes; with onlyUnchecked, checked items stay in the inbox.
	async splitSharedInbox(onlyUnchecked) {
		const cm = window.easyMDEInstance?.codemirror;
		if (!cm || !isSharedInboxNote({ title: this.noteEditorTitle })) return;

		const lines = cm.getValue().split('\n');
		const selectedItems = parseInboxItems(lines).filter(item => !(onlyUnchecked && _isCheckedLine(item.lines[0])));
		const items = dedupeInboxItems(selectedItems.map(item => ({ ...item, lines: [...item.lines] })));
		if (!items.length) {
			this.showToast({ title: 'Nothing to Split', description: 'No matching inbox items.' });
			return;
		}

		this.showToast({ title: 'Splitting Inbox', description: `Resolving ${items.length} link(s)...` });
		const resolvedFirstLines = await _mapInBatches(items.map(item => item.lines[0]), SPLIT_RESOLVE_CONCURRENCY, _resolveInboxLine);
		const resolvedItems = dedupeInboxItems(items.map((item, index) => ({ ...item, lines: [resolvedFirstLines[index], ...item.lines.slice(1)] })));

		for (const item of resolvedItems) {
			const firstLine = item.lines[0];
			const inlineTags = [...firstLine.matchAll(/(?:^|\s)#([\w.-]+)/g)].map(match => match[1].toLowerCase());
			const body = firstLine.replace(CHECKBOX_PREFIX_RE, '').replace(/^\s*[-*+]\s+/, '').replace(/(?:^|\s)#[\w.-]+/g, '').trim();
			const title = (body.match(/^\[([^\]]+)\]\(/)?.[1] || body).substring(0, 100) || 'Shared item';
			await this.addNote(title, item.lines.join('\n').trim(), null, [...new Set(['shared', ...inlineTags])]);
		}

		// Remove every line of the split items (duplicates included); keep the rest, collapsing blank runs.
		const removedLineIndexes = new Set(selectedItems.flatMap(item => Array.from({ length: item.end - item.start + 1 }, (_, offset) => item.start + offset)));
		cm.setValue(lines.filter((line, index) => !removedLineIndexes.has(index)).join('\n').replace(/\n{3,}/g, '\n\n').trim());
		await this.saveNote(true);
		const skipped = selectedItems.length - resolvedItems.length;
		this.showToast({ title: 'Inbox Split', description: `Created ${resolvedItems.length} note(s)${skipped ? `, ${skipped} duplicate(s) skipped` : ''}.` });
	},

	// Split button lives in the shared EasyMDE toolbar; only show it on the Shared Inbox.
	updateSplitInboxButton() {
		document.querySelector('.EasyMDEContainer .editor-toolbar button.split-inbox')
			?.classList.toggle('hidden', !isSharedInboxNote({ title: this.noteEditorTitle }));
	},

	// Toolbar "Paste image": read clipboard directly, bypassing the keyboard (Gboard "image pasting not supported").
	async handlePasteImageFromClipboard(cm) {
		if (!navigator.clipboard?.read) {
			this.showToast({ variant: 'error', title: 'Paste Not Supported', description: 'This browser cannot read images from the clipboard. Use "Insert image from file" instead.' });
			return;
		}
		try {
			const items = await navigator.clipboard.read();
			for (const item of items) {
				const imageType = item.types.find(type => type.startsWith('image/'));
				if (!imageType) continue;
				this.insertImageBlob(cm, await item.getType(imageType));
				return;
			}

			// Android often puts an image as HTML (<img src>) or a URL instead of bitmap data (e.g. "Copy image" in Chrome).
			const imageSource = await _findClipboardImageSource(items);
			if (imageSource?.startsWith('data:image/')) {
				this.insertImageBlob(cm, await (await fetch(imageSource)).blob());
				return;
			}
			if (imageSource) {
				cm.replaceSelection(`\n![Image](${imageSource})\n`);
				return;
			}

			// Screenshots copied from the Android gallery/screenshot tool are usually not readable by web pages.
			const foundTypes = [...new Set(items.flatMap(item => item.types))].join(', ') || 'nothing';
			console.warn('Clipboard has no image, types:', foundTypes);
			if (confirm(`The clipboard has no image Chrome can read (found: ${foundTypes}).\n\nPick an image file instead?`)) {
				this.handleInsertImageFromFile(cm);
			}
		} catch (err) {
			console.error("Clipboard read failed", err);
			this.showToast({ variant: 'error', title: 'Paste Failed', description: 'Clipboard access was denied or unavailable.' });
		}
	},

	// Toolbar "Insert image from file": gallery/file picker fallback that works everywhere.
	handleInsertImageFromFile(cm) {
		const input = document.createElement('input');
		input.type = 'file';
		input.accept = 'image/*';
		input.onchange = () => this.insertImageBlob(cm, input.files?.[0]);
		input.click();
	},

	async extractArticle(url) {
		let html;
		try {
			console.log('Attempting direct fetch...');
			const response = await fetch(url);
			if (!response.ok) throw new Error('Direct fetch failed with status: ' + response.status);
			html = await response.text();
			console.log('Direct fetch successful.');
		} catch (e) {
			console.log('Direct fetch failed, falling back to proxy...', e.message);
			const proxyResponse = await fetch(`/api/proxy?url=${encodeURIComponent(url)}`);
			if (!proxyResponse.ok) throw new Error('Proxy fetch also failed with status: ' + proxyResponse.status);
			html = await proxyResponse.text();
			console.log('Proxy fetch successful.');
		}

		if (typeof Readability === 'undefined') {
			throw new Error("Readability.js script not loaded.");
		}

		const doc = new DOMParser().parseFromString(html, 'text/html');
		const reader = new Readability(doc);
		const article = reader.parse();

		if (article && article.content) {
			const REGEX_IMAGE = /<meta[^>]*property=["']\w+:image["'][^>]*content=["']([^"']*)["'][^>]*>/i;

			article.lead_image_url = article.lead_image_url || html?.match(REGEX_IMAGE)?.[1];

			return article;
		} else {
			throw new Error("Readability could not parse the article.");
		}
	},

	async clipNoteContent(noteId, skipSave) {
		if (!noteId) return;

		this.isSyncing = 'Clipping note content...';
		document.body.style.cursor = 'wait';
		try {
			const note = await this.getNote(noteId);

			let content = window.easyMDEInstance?.codemirror?.getSelection?.()
				|| window.easyMDEInstance?.value?.() 
				|| this.noteEditorContent 
				|| note?.content 
				|| '';

			const urlRegex = /(https?:\/\/[^\s\(\)\[\]]+)/;
			const match = note.content.match(urlRegex);
			if (!match) throw new Error("No URL found in the note to clip.");

			const urlToClip = match[0];
			const article = await this.extractArticle(urlToClip);

			const newContent = (!article)
				? content
				: [
					content,
					'---',
					article.textContent?.trim?.(),
					article.lead_image_url ? `![](${article.lead_image_url})\n\n` : '',
				].join('\n\n').trim();

			// Remove the #needs-clipping tag
			const newTags = (note.tags || []).filter(tag => tag !== '#needs-clipping');

			// Update the note in the editor if it's currently being edited
			this.noteEditorContent = newContent;
			this.noteEditorTags = newTags.join(', ');
			if (window.easyMDEInstance) window.easyMDEInstance.value(newContent);

			// Save the note
			if (!skipSave) await this.updateNote(noteId, {
				title: note.title || article?.title,
				content: newContent,
				tags: newTags
			});

			this.showToast({
				title: 'Content Clipped',
				description: 'Article content has been successfully extracted.'
			});

			return newContent;
		} catch (error) {
			console.error('Failed to clip content:', error);
			this.showToast({
				variant: 'error',
				title: 'Clipping Failed',
				description: error.message
			});
		} finally {
			document.body.style.cursor = 'default';
			this.isSyncing = false;
		}
	},

	createNewNote() {
		this.editingNoteId = new Date().toString().substr(0, 21);
		this.noteEditorNoteId = null;
		this.noteEditorTitle = '';
		this.updateSplitInboxButton();
		this.noteEditorContent = '';
		this.noteEditorReminder = '';
		this.noteEditorTags = '';
		this.noteEditorBodyEncoded = true;

		this.$nextTick(() => this.prepareEasyMDE(this.editingNoteId));
		this.$nextTick(() => document.getElementById('note-title').setAttribute('placeholder', 'Note at ' + new Date().toString().substr(0, 21)));

		window.location.hash = '#new_note';
	},

	async editNote(id, options={}) {
		if (this.editorAutosaveIntervalId) {
			clearInterval(this.editorAutosaveIntervalId);
		}
		this.editingNoteId = id;

		// Load local version immediately for better perceived performance
		await this.loadNoteIntoEditor(id, options);

		window.location.hash = '#edit_note-' + id;

		this.editorAutosaveIntervalId = setInterval(() => {
			this.autosaveCurrentNote();
		}, 60 * 1000);

		// Start the 10s live-sync poll (S3-only, download-only) for this note
		if (!this.liveSyncIntervalId) {
			this.liveSyncIntervalId = setInterval(() => {
				this.checkActiveNoteForRemoteUpdate();
			}, 10 * 1000);
		}

		// Perform remote sync check in the background
		try {
			const userId = this.user ? this.user.id : null;
			const storedData = await getEncryptedSettingsDB();
			const encryptedSettings = storedData ? storedData.encryptedSettings : null;

			if (encryptedSettings && userId) {
				const credentials = await decryptSettings(encryptedSettings, userId);
				if (credentials) {
					const localNote = await getNoteDB(id);
					const remoteMeta = await _GLOBAL.getNoteMetadataFromS3(localNote || id, credentials);

					if (remoteMeta && localNote && new Date(remoteMeta.lastModified) > new Date(localNote.updatedAt)) {
						const remoteNote = await _GLOBAL.downloadNoteFromS3(localNote || id, credentials);

						if (remoteNote.content) {
							const updatedNote = await this.mergeRemoteNote(remoteNote);
							// Note: mergeRemoteNote already updates the editor if editingNoteId matches
						}
					}
				}
			}
		} catch (error) {
			console.error('Pre-edit sync check failed:', error);
			// We don't necessarily need to show an error here if the local note is already loaded,
			// but it helps the user know they might not have the latest version.
			/*
			this.showToast({
				variant: 'error',
				title: 'Sync Check Failed',
				description: 'Could not verify the latest version of the note. Please sync manually.'
			});
			*/
		}
	},

	// --- Note Editor Methods (moved from noteEditor component) ---
	async loadNoteIntoEditor(noteOrId, options={}) {
		this.isEditorLibLoaded = !!window.EasyMDE;
		const isId = typeof noteOrId === 'string';
		const id = isId ? noteOrId : noteOrId.id;

		if (this.noteEditorNoteId === id && window.easyMDEInstance) return;
		this.noteEditorNoteId = id;
		if (!this.noteEditorNoteId) return;

		const note = isId ? await this.getNote(id) : noteOrId;

		if (note) {
			let finalContent = note.content;
			this.noteEditorIsEncrypted = !!note.isEncrypted;
			this.currentNotePassword = null;

			if (note.isEncrypted) {
				const pwd = prompt("This note is encrypted. Please enter the password to view/edit:");
				if (!pwd) {
					this.showToast({ variant: 'error', title: 'Cancelled', description: 'Cannot view note without password.' });
					this.cancelEdit();
					return;
				}
				try {
					finalContent = await _GLOBAL.decrypt(note.content, pwd);
					this.currentNotePassword = pwd;
				} catch (e) {
					console.error("Decryption failed:", e);
					this.showToast({ variant: 'error', title: 'Decryption Failed', description: 'Incorrect password or corrupted content.' });
					this.cancelEdit();
					return;
				}
			}

			this.noteEditorTitle = note.title;
			this.$nextTick(() => this.updateSplitInboxButton());
			this.noteEditorContent = finalContent;
			this.noteEditorBaseContent = finalContent; // Capture base content for merge
			this.noteEditorReminder = note.reminder || '';
			this.noteEditorTags = note.tags ? note.tags.join(', ') : '';
			this.noteEditorBodyEncoded = note.bodyEncoded !== false;

			// DEPRECATED: went with the old preview debounce; previewRender now compares the text itself
			// window.__previewDebounceCached = undefined;
			// window.__previewDebounceTimer = undefined;

			// Adaptive editor options for very long notes (perf)
			if (window.easyMDEInstance?.codemirror) {
				const isLong = finalContent.length > EDITOR_LONG_NOTE_THRESHOLD;
				if (this._lastEditorLongMode !== isLong) {
					this._lastEditorLongMode = isLong;
					// DEPRECATED: lineNumbers followed only the long-note mode.
					window.easyMDEInstance.codemirror.setOption('lineNumbers', !IS_ANDROID && !isLong);
				}
			}
		} else {
			this.showToast({ variant: 'error', title: 'Error', description: 'Note not found.' });
			this.editingNoteId = null;
		}

		this.$nextTick(() => this.prepareEasyMDE(id, options));
	},

	toggleNoteEncryption() {
		const app = this;
		if (app.noteEditorIsEncrypted) {
			// Ask if they want to decrypt the note (remove encryption)
			const confirmDecrypt = confirm("Do you want to decrypt this note (remove password protection permanently)?");
			if (confirmDecrypt) {
				app.noteEditorIsEncrypted = false;
				app.currentNotePassword = null;
				app.showToast({ title: 'Decryption Pending', description: 'Save the note to remove password protection.' });
				app.updatePadlockIcon();
			}
		} else {
			// Prompt for a password to encrypt
			const pwd = prompt("Enter a password to encrypt this note (this password is NOT stored anywhere):");
			if (!pwd) {
				app.showToast({ variant: 'error', title: 'Cancelled', description: 'Encryption was cancelled.' });
				return;
			}
			const pwdConfirm = prompt("Please confirm your password:");
			if (pwd !== pwdConfirm) {
				app.showToast({ variant: 'error', title: 'Error', description: 'Passwords do not match.' });
				return;
			}
			app.noteEditorIsEncrypted = true;
			app.currentNotePassword = pwd;
			app.showToast({ title: 'Encryption Pending', description: 'Save the note to finalize password protection.' });
			app.updatePadlockIcon();
		}
	},

	updatePadlockIcon() {
		const lockBtn = document.querySelector('.EasyMDEContainer .editor-toolbar button.fa-lock, .EasyMDEContainer .editor-toolbar button.fa-unlock-alt');
		if (lockBtn) {
			if (this.noteEditorIsEncrypted) {
				lockBtn.className = 'fa fa-lock active text-yellow-500';
				lockBtn.title = 'Note is Encrypted (Click to Decrypt)';
			} else {
				lockBtn.className = 'fa fa-unlock-alt';
				lockBtn.title = 'Note is Unencrypted (Click to Encrypt)';
			}
		}
	},

	async saveNote(isAuto) {
		if (this.isSaving) return;
		this.isSaving = true;
		try {
			let finalTitle = this.noteEditorTitle.trim();
			if (!finalTitle) {
				// If title is empty or just whitespace, use a default title
				finalTitle = 'Note at ' + new Date().toString().substr(0, 21); // Use a more readable format
			}

			let rawContent = window.easyMDEInstance?.value() || this.noteEditorContent;
			let isEncrypted = this.noteEditorIsEncrypted;

			// Tag the note with the root hostname of each link (from plaintext, before encryption).
			// Shared Inbox is skipped: its lines already carry inline #host tags.
			let tags = this.noteEditorTags.split(',').map(tag => tag.trim()).filter(tag => tag);
			if (!isSharedInboxNote({ title: finalTitle, tags })) {
				tags = appendContentHostTags(tags, rawContent);
				this.noteEditorTags = tags.join(', ');
			}

			if (isEncrypted) {
				if (!this.currentNotePassword) {
					const pwd = prompt("Enter a password to encrypt this note:");
					if (!pwd) {
						this.showToast({ variant: 'error', title: 'Error', description: 'A password is required to save an encrypted note.' });
						return;
					}
					this.currentNotePassword = pwd;
				}
				rawContent = await _GLOBAL.encrypt(rawContent, this.currentNotePassword);
			}

			const noteData = {
				title: finalTitle,
				content: rawContent,
				reminder: this.noteEditorReminder.trim() !== '' ? this.noteEditorReminder : undefined,
				tags: tags,
				bodyEncoded: this.noteEditorBodyEncoded,
				isEncrypted: isEncrypted,
			};

			if (this.noteEditorNoteId && this.noteEditorNoteId !== 'new') {
				await this.updateNote(this.noteEditorNoteId, noteData);
			} else {
				const newNote = await this.addNote(noteData.title, noteData.content, noteData.reminder, noteData.tags, noteData.bodyEncoded, isEncrypted);
				if (newNote) {
					this.noteEditorNoteId = newNote.id;
				}
			}

			if (!isAuto) {
				this.cancelEdit();
				this.fetchNotes();
			}
			this.noteEditorBaseContent = null; // Reset base content
		} finally {
			this.isSaving = false;
		}
	},

	async createGist(content, title, isPublic, description) {
		if (!this.githubGistToken) {
			this.showToast({ variant: 'error', title: 'GitHub Token Required', description: 'Please set a GitHub Personal Access Token (with gist scope) in Settings.' });
			return null;
		}

		const filename = (title || 'untitled').replace(/[^a-zA-Z0-9-_ ]/g, '').replace(/\s+/g, '-').substring(0, 50) + '.md';

		try {
			const response = await fetch('https://api.github.com/gists', {
				method: 'POST',
				headers: {
					'Authorization': `token ${this.githubGistToken}`,
					'Content-Type': 'application/json',
					'Accept': 'application/vnd.github.v3+json',
				},
				body: JSON.stringify({
					description: description || title || 'Shared from FeatherNote',
					public: isPublic,
					files: {
						[filename]: { content }
					}
				}),
			});

			if (!response.ok) {
				const err = await response.json().catch(() => ({}));
				throw new Error(err.message || `GitHub API error: ${response.status}`);
			}

			const gist = await response.json();
			return gist.html_url;
		} catch (error) {
			console.error('Gist creation error:', error);
			this.showToast({
				variant: 'error',
				title: 'Gist Failed',
				description: error.message || 'Could not create GitHub Gist.'
			});
			return null;
		}
	},

	async shareToGist() {
		const content = window.easyMDEInstance?.value();
		if (!content || !content.trim()) {
			this.showToast({ variant: 'error', title: 'Cannot Share', description: 'You cannot share an empty note.' });
			return;
		}

		if (!this.githubGistToken) {
			this.showToast({ variant: 'error', title: 'GitHub Token Required', description: 'Please set a GitHub Personal Access Token (with gist scope) in Settings.' });
			return;
		}

		const description = prompt('Gist description (optional):', this.gistDescription || this.noteEditorTitle);
		if (description === null) return; // User cancelled

		const isPublic = this.gistPublic;
		this.showToast({ title: 'Publishing to GitHub Gist...', description: isPublic ? 'Creating public gist...' : 'Creating private gist...' });

		const gistUrl = await this.createGist(content, this.noteEditorTitle, isPublic, description || this.noteEditorTitle);
		if (gistUrl) {
			this.showToast({
				title: isPublic ? 'Public Gist Created' : 'Private Gist Created',
				description: 'A shareable link has been created and copied to your clipboard.'
			});
			navigator.clipboard.writeText(gistUrl);
			this.showToast({ title: 'Gist URL copied to clipboard', description: gistUrl });
			window.open(gistUrl, '_blank');
		}
	},

	async shareNote() {
		const content = window.easyMDEInstance?.value();
		if (!content || !content.trim()) {
			this.showToast({ variant: 'error', title: 'Cannot Share', description: 'You cannot share an empty note.' });
			return;
		}

		let published = false;

		// Nostr publishing if configured
		if (this.nostrPrivateKey && this.nostrRelays) {
			try {
				const relays = this.nostrRelays.split(',').map(r => r.trim()).filter(r => r);
				const tags = this.noteEditorTags.split(',').map(tag => tag.trim()).filter(tag => tag);

				this.showToast({ title: 'Publishing to Nostr Relays...', description: this.nostrRelays });
				const result = await publishPublicNoteToRelays(
					relays,
					this.nostrPrivateKey,
					content,
					this.noteEditorTitle,
					tags
				);

				if (result.success) {
					published = true;
					this.showToast({
						title: 'Published to Nostr',
						description: 'A shareable link has been created and copied to your clipboard.'
					});
					navigator.clipboard.writeText(result.url);

					this.showToast({ title: 'Share Nostr URL copied to clipboard', description: result.url });
					window.open(result.url, '_blank');
				} else {
					throw new Error(result.error || 'Failed to publish to Nostr relays.');
				}
			} catch (error) {
				console.error('Nostr publish error:', error);
				this.showToast({
					variant: 'error',
					title: 'Nostr Publish Failed',
					description: error.message
				});
			}
		}
		if (published) return published; // Stop execution if Nostr was attempted

		// S3 pre-signed URL publishing
		const storedData = await getEncryptedSettingsDB();
		const encryptedSettings = storedData ? storedData.encryptedSettings : null;
		if (encryptedSettings) {
			const credentials = await decryptSettings(encryptedSettings, this.userId);
			if (credentials && credentials.s3Bucket) {
				try {
					await ensurePreviewLibs();
					let shareHtml = marked.parse(content);
					const encryptShare = !(confirm("Do you want to encrypt this shared S3 link publish without a password?"));
					if (encryptShare) {
						const sharePassword = prompt("Enter a password for the viewer of this link (do not forget it!):");
						if (!sharePassword) {
							this.showToast({ variant: 'error', title: 'Cancelled', description: 'Sharing cancelled.' });
							return;
						}

						const wrappedHtml = `<h1 style="font-size: 2.25rem; font-weight: 800; margin-bottom: 1.5rem; padding-bottom: 0.5rem; border-bottom: 1px solid #e5e7eb;">${escapeHtml(this.noteEditorTitle)}</h1><div>${shareHtml}</div>`;
						const encryptedPayload = await _GLOBAL.encrypt(wrappedHtml, sharePassword);

						try {
							const template = await fetch('/self-decrypting.html').then(r => r.text());
							shareHtml = template
								.replaceAll('{{TITLE}}', () => escapeHtml(this.noteEditorTitle))
								.replace('{{ENCRYPTED_PAYLOAD}}', () => encryptedPayload);
						} catch (e) {
							console.error('Failed to load self-decrypting template:', e);
							this.showToast({ variant: 'error', title: 'Error', description: 'Could not load the encryption template.' });
							return;
						}
					}

				this.showToast({ title: 'Publishing to S3...', description: 'Creating a shareable link via S3.' });
					const note = {
						id: this.noteEditorNoteId || generateUniqueId(this.noteEditorTitle),
						title: this.noteEditorTitle,
						content: content,
						updatedAt: new Date().toISOString(),
						html: encryptShare ? shareHtml : marked.parse(content),
					};
					await uploadNoteToS3(note, credentials);
					const url = await getPresignedUrl(note, credentials);
					if (url) {
						published = true;
						this.showToast({
							title: 'Published to S3',
							description: 'A shareable link has been created and copied to your clipboard.'
						});
						navigator.clipboard.writeText(url);
						this.showToast({ title: 'Share S3 URL copied to clipboard', description: url });
						window.open(url, '_blank');
					} else {
						throw new Error('Failed to create S3 pre-signed URL.');
					}
				} catch (error) {
					console.error('S3 publish error:', error);
					this.showToast({
						variant: 'error',
						title: 'S3 Publish Failed',
						description: error.message
					});
				}
			}
		}
		if (published) return published; // Stop execution if S3 was attempted

		// GitHub Gist publishing
		if (this.githubGistToken) {
			try {
				const isPublic = this.gistPublic;
				this.showToast({ title: 'Publishing to GitHub Gist...', description: isPublic ? 'Creating public gist...' : 'Creating private gist...' });
				const gistUrl = await this.createGist(content, this.noteEditorTitle, isPublic, this.gistDescription);
				if (gistUrl) {
					published = true;
					this.showToast({
						title: isPublic ? 'Public Gist Created' : 'Private Gist Created',
						description: 'A shareable link has been created and copied to your clipboard.'
					});
					navigator.clipboard.writeText(gistUrl);
					this.showToast({ title: 'Gist URL copied to clipboard', description: gistUrl });
					window.open(gistUrl, '_blank');
				}
			} catch (error) {
				console.error('Gist publish error:', error);
				this.showToast({
					variant: 'error',
					title: 'Gist Publish Failed',
					description: error.message
				});
			}
		}
		if (published) return published; // Stop execution if Gist was attempted

		// Fallback using server storage
		try {
			this.showToast({ title: 'Publishing...', description: 'Creating a shareable link via the server.' });
			
			let finalContent = content;
			let isEncrypted = false;
			const encryptShare = confirm("Do you want to encrypt this shared server link with a password?");
			if (encryptShare) {
				const sharePassword = prompt("Enter a password for the viewer of this link (do not forget it!):");
				if (!sharePassword) {
					this.showToast({ variant: 'error', title: 'Cancelled', description: 'Sharing cancelled.' });
					return;
				}
				finalContent = await _GLOBAL.encrypt(finalContent, sharePassword);
				isEncrypted = true;
			}

			const response = await fetch('/api/publish', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({
					title: this.noteEditorTitle,
					content: finalContent,
					isEncrypted: isEncrypted
				}),
			});

			const data = await response.json();

			if (response.ok && data.url) {
				published = true;
				const fullUrl = window.location.origin + data.url;
				this.showToast({
					title: 'Note Published',
					description: 'A shareable link has been created and copied to your clipboard.'
				});
				navigator.clipboard.writeText(fullUrl);
				this.showToast({ title: 'Share URL copied to clipboard', description: fullUrl });
				window.open(fullUrl, '_blank');
			} else {
				throw new Error(data.error || 'Failed to create shareable link.');
			}
		} catch (error) {
			console.error('Share error:', error);
			this.showToast({
				variant: 'error',
				title: 'Sharing Failed',
				description: error.message
			});
		}
	},

	cancelEdit() {
		if (this.editorAutosaveIntervalId) {
			clearInterval(this.editorAutosaveIntervalId);
			this.editorAutosaveIntervalId = null;
		}
		if (this.liveSyncIntervalId) {
			clearInterval(this.liveSyncIntervalId);
			this.liveSyncIntervalId = null;
		}
		window.easyMDEInstance?.toTextArea?.();
		window.easyMDEInstance = null;

		if (window.location.hash.includes('_note')) {
			window.location.hash = this._tagHash();
		}

		this.editingNoteId = null;
	},

	async processWithAI(promptType) {
		const content = window.easyMDEInstance?.value();
		if (!content || !content.trim()) {
			this.showToast({ variant: 'error', title: `Cannot ${promptType}`, description: `You cannot ${promptType} an empty note.` });
			return;
		}

		if (!this.aiApiKey || !this.aiApiRoute) {
			this.showToast({ variant: 'error', title: 'AI Not Configured', description: 'Please configure your AI API key and route in the settings.' });
			return;
		}

		let systemPrompt = 'Strictly direct concise straight answer, no foreword or quote. ';
		let userPrompt = '';

		if (promptType === 'improve') {
			systemPrompt += 'You are a helpful assistant that improves text. You will correct grammar, spelling, and make the text more fluent and clear.';
			userPrompt = `Improve the following text:\n\n---\n${content}`;
		} else if (promptType === 'summarize') {
			systemPrompt += 'You are a helpful assistant that summarizes text.';
			userPrompt = `Summarize the following text:\n\n---\n${content}`;
		} else if (promptType === 'extractTags') {
			systemPrompt += 'You are a helpful assistant that extracts tags from text. Return a comma-separated list of tags. Consider the existing tags and the content, and return a new list of tags that is relevant to the content.';
			userPrompt = `Extract tags (maximum 7 tags, each tag is mostly single concise meaningful word) from the following text, considering the existing tags. **Only response in plain string lowercase comma-separated text**.\n\nExisting tags: [${this.noteEditorTags}]\n\nContent:\n---\n${content}`;
		} else {
			this.showToast({ variant: 'error', title: 'Invalid AI Action', description: 'The requested AI action is not supported.' });
			return;
		}

		// userPrompt = prompt(systemPrompt, userPrompt);

		document.body.style.cursor = 'wait';
		try {
			const response = await fetch(this.aiApiRoute, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'Authorization': `Bearer ${this.aiApiKey}`
				},
				body: JSON.stringify({
					model: this.aiModel || 'gemini-flash-lite-latest',
					messages: [
						{ role: 'system', content: systemPrompt },
						{ role: 'user', content: userPrompt }
					],
					// reasoning_effort: 'low',
					stream: false,
					temperature: 0.2,
					extra_body: {
						google: {
							thinking_config: {
								thinking_budget: 0,
							},
						}
					}
				})
			});

			if (!response.ok) {
				const errorData = await response.json();
				throw new Error(errorData?.error?.message || errorData?.error || 'AI API request failed');
			}

			const data = await response.json();
			const resultText = data.choices[0].message.content;

			if (promptType === 'improve') {
				this.noteEditorContent = resultText;
				if (window.easyMDEInstance) window.easyMDEInstance.value(resultText);
				this.showToast({ title: 'Text Improved', description: 'The note content has been improved by AI.' });
			} else if (promptType === 'summarize') {
				const newContent = `${content}\n\n---\n\n**AI Summary:**\n${resultText}`;
				this.noteEditorContent = newContent;
				if (window.easyMDEInstance) window.easyMDEInstance.value(newContent);
				this.showToast({ title: 'Summary Generated', description: 'The AI summary has been added to the note.' });
			} else if (promptType === 'extractTags') {
				this.noteEditorTags = resultText.toLowerCase();
				document.querySelector('#note-tags')?.focus();
				document.querySelector('#note-tags')?.scrollIntoView();
				this.showToast({ title: 'Tags Extracted', description: 'The AI has extracted tags from the note.' });
			}
		} catch (error) {
			console.error(`AI ${promptType} error:`, error);
			this.showToast({ variant: 'error', title: `AI ${promptType} Failed`, description: error.message });
		} finally {
			document.body.style.cursor = 'default';
		}
	},

	async improveWithAI() {
		await this.processWithAI('improve');
	},

	async summarizeWithAI() {
		await this.processWithAI('summarize');
	},

	async extractTagsWithAI() {
		await this.processWithAI('extractTags');
	},

	// --- Settings Dialog Data & Methods (moved from settingsDialog component) ---
	settingsDialogIsOpen: false,
	s3Region: '',
	s3Bucket: '',
	s3Subfolder: '',
	s3Endpoint: '',
	accessKeyId: '',
	secretAccessKey: '',
	isManualSyncing: false,
	isSavingSettings: false,
	exportString: '',
	exportUserId: '',
	importString: '',
	showImportModal: false,
	showExportModal: false,

	nostrPrivateKey: '',
	nostrRelays: '',

	pinataJwt: '',
	pinataApiKey: '',
	pinataSecretApiKey: '',
	ipfsGateway: '',
	useDirectIpfs: false,
	disableIPFS: true, // Temporary flag to disable all IPFS sync
	ipfsRootCid: '',

	aiApiKey: '',
	aiApiRoute: '',
	aiModel: '',

	firebaseConfig: '',
	firebaseVapidKey: '',
	firebaseScheduleUrl: `https://${location.host}/api/schedule-notification`,

	get userId() {
		return this.user ? this.user.id : null;
	},


	async loadSettingsFromStorage() {
		const storedData = await getEncryptedSettingsDB();
		if (!storedData || !storedData.encryptedSettings) return;

		const encryptedSettings = storedData.encryptedSettings;

		const decrypted = await decryptSettings(encryptedSettings, this.userId).catch(error => {
			this.showToast({ title: 'Settings Decryption Error', description: error.message });
		});
		if (!decrypted) return;

		this.s3Bucket = decrypted.s3Bucket || '';
		this.s3Region = decrypted.s3Region || '';
		this.s3Endpoint = decrypted.s3Endpoint || '';
		this.s3Subfolder = decrypted.s3Subfolder || '';
		this.accessKeyId = decrypted.accessKeyId || '';
		this.secretAccessKey = decrypted.secretAccessKey || '';
		this.nostrPrivateKey = decrypted.nostrPrivateKey || '';
		this.pinataJwt = decrypted.pinataJwt || '';
		this.pinataApiKey = decrypted.pinataApiKey || '';
		this.pinataSecretApiKey = decrypted.pinataSecretApiKey || '';
		this.ipfsGateway = decrypted.ipfsGateway || '';
		this.useDirectIpfs = decrypted.useDirectIpfs !== undefined ? !!decrypted.useDirectIpfs : true;
		this.disableIPFS = decrypted.disableIPFS || true; // Temporary flag to disable IPFS
		this.ipfsRootCid = decrypted.ipfsRootCid || '';
		window.ipfsRootCid = this.ipfsRootCid; // Sync to global for IPFS module
		this.aiApiKey = decrypted.aiApiKey || '';
		this.aiApiRoute = decrypted.aiApiRoute || '';
		this.aiModel = decrypted.aiModel || '';

		this.firebaseConfig = decrypted.firebaseConfig || '';
		this.firebaseVapidKey = decrypted.firebaseVapidKey || '';
		this.firebaseScheduleUrl = decrypted.firebaseScheduleUrl || '';

		this.gitRepoUrl = decrypted.gitRepoUrl || '';
		this.gitBranch = decrypted.gitBranch || '';
		this.gitUsername = decrypted.gitUsername || '';
		this.gitToken = decrypted.gitToken || '';
		this.gitCorsProxy = decrypted.gitCorsProxy || '';
		this.gitEmail = decrypted.gitEmail || '';

		this.githubGistToken = decrypted.githubGistToken || '';
		this.gistPublic = decrypted.gistPublic !== undefined ? !!decrypted.gistPublic : false;
		this.gistDescription = decrypted.gistDescription || '';
	},

	async handleSave(isAutoSave = false) {
		this.isSavingSettings = true;
		if (!isAutoSave) localStorage.setItem('feathernote-nostr-relays', this.nostrRelays);

		// Get existing settings to preserve the secret key if not changed
		const storedData = await getEncryptedSettingsDB();
		const existingEncrypted = storedData ? storedData.encryptedSettings : null;
		let existingSettings = {};
		if (existingEncrypted) {
			const existingDecrypted = await decryptSettings(existingEncrypted, this.userId);
			if(existingDecrypted) existingSettings = existingDecrypted;
		}

		const settingsToStore = {
			s3Bucket: this.s3Bucket,
			s3Region: this.s3Region,
			s3Endpoint: this.s3Endpoint,
			s3Subfolder: this.s3Subfolder,
			accessKeyId: this.accessKeyId,
			secretAccessKey: existingSettings.secretAccessKey || '',
			nostrPrivateKey: this.nostrPrivateKey,
			pinataJwt: this.pinataJwt,
			pinataApiKey: this.pinataApiKey,
			pinataSecretApiKey: this.pinataSecretApiKey,
			ipfsGateway: this.ipfsGateway,
			useDirectIpfs: this.useDirectIpfs,
			disableIPFS: this.disableIPFS,
			ipfsRootCid: this.ipfsRootCid,
			aiApiKey: this.aiApiKey,
			aiApiRoute: this.aiApiRoute,
			aiModel: this.aiModel,
			firebaseConfig: this.firebaseConfig,
			firebaseVapidKey: this.firebaseVapidKey,
			firebaseScheduleUrl: this.firebaseScheduleUrl,
			gitRepoUrl: this.gitRepoUrl,
			gitBranch: this.gitBranch,
			gitUsername: this.gitUsername,
			gitToken: this.gitToken,
			gitCorsProxy: this.gitCorsProxy,
			gitEmail: this.gitEmail,
			githubGistToken: this.githubGistToken,
			gistPublic: this.gistPublic,
			gistDescription: this.gistDescription
	};

		if (this.secretAccessKey) {
			// Only update the secret key if a new one is entered
			settingsToStore.secretAccessKey = this.secretAccessKey;
		}
		if (this.githubGistToken) {
			settingsToStore.githubGistToken = this.githubGistToken;
		}

		const encryptedSettings = await encryptSettings(settingsToStore, this.userId, this.nostrPrivateKey);

		// Save encrypted settings to IndexedDB
		await saveEncryptedSettingsDB(encryptedSettings, this.userId);
		console.log('handleSave: Encrypted settings saved to IndexedDB.');

		this.isSavingSettings = false;
		
		this.showToast({ title: 'Settings Saved', description: 'Your encrypted settings have been updated.' });
		// this.settingsDialogIsOpen = false;
		this.lastSyncHash = null; // a new provider needs a sync even when no note changed
		this.syncNotes(true);
	},

	async handleSync() {
		this.isManualSyncing = true;
		await this.syncNotes(false);
		this.isManualSyncing = false;
	},

	async handleExport() {
		this.exportUserId = this.userId || 'anonymous';
		const storedData = await getEncryptedSettingsDB();
		const encryptedString = storedData ? storedData.encryptedSettings : null;
		if (encryptedString) {
			this.exportString = encryptedString;

			await navigator.clipboard.writeText(encryptedString);
			const copyText = document.querySelector('textarea[x-model="exportString"]');
			copyText.select();
			copyText.setSelectionRange(0, 99999);
			document.execCommand("copy");

		} else {
			this.showToast({ variant: 'error', title: 'Nothing to Export', description: 'No saved settings found.' });
		}
		this.showExportModal = true; // Ensure the modal opens
		setTimeout(_ => document.querySelector('[x-model="exportString"]').scrollIntoView(), 0.5e3);
	},

	copyExportUserIdToClipboard() {
		navigator.clipboard.writeText(this.exportUserId);
		this.showToast({ title: 'Copied!', description: 'User ID copied to clipboard.' });
	},

	copyExportStringToClipboard() {
		var copyText = document.querySelector('[x-model="exportString"]');
		copyText.select();
		copyText.setSelectionRange(0, 99999);

		navigator.clipboard.writeText(this.exportString);
		this.showToast({ title: 'Copied!', description: 'Encrypted settings string copied to clipboard.' });
	},

	async openImport() {
		this.importString = '';
		this.showImportModal = true;
		setTimeout(_ => document.querySelector('[x-model="importString"]').scrollIntoView(), 0.5e3);
	},

	async handleImport() {
		const userId = this.user ? this.user.id : null;

		try {
			const parsed = JSON.parse(this.importString?.trim());
			if (parsed.salt && parsed.iv && parsed.content) {
				await saveEncryptedSettingsDB(this.importString, userId);
				await this.loadSettingsFromStorage();
				this.showToast({ title: 'Settings Imported', description: 'Your encrypted settings have been imported.' });
				await this.handleSave();
				this.importString = '';
				this.showImportModal = false; // Close the modal after successful import
			} else {
				throw new Error('Invalid or incomplete settings data.');
			}
		} catch (error) {
			console.error(error);
			this.showToast({ variant: 'error', title: 'Import Failed', description: 'The provided string is not a valid encrypted settings configuration.' });
		}
	},
})); });
