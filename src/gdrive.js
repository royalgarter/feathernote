_GLOBAL = _GLOBAL || (typeof window !== 'undefined' ? window : self);

/*
 * FeatherNote Google Drive Sync
 *
 * This file contains the logic for authenticating with Google and syncing notes
 * to the user's Google Drive using the App Data folder.
 *
 * The sync logic implements a "last-write-wins" strategy.
 */

// --- Constants and State ---

// IMPORTANT: These must be configured in your Google Cloud project.
// See README.md for details.
const GDRIVE_API_KEY = ''; // Placeholder - might not be needed for AppData folder access
const GDRIVE_SCOPES = 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/userinfo.email openid';
const APP_FOLDER_NAME = 'FeatherNote';
// Not inside APP_FOLDER_NAME: older app versions read every file in there as a note
const IMAGE_FOLDER_NAME = 'FeatherNote Images';
const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable';
const GDRIVE_NO_TOKEN_MESSAGE = 'Google Drive is not signed in.';

let gapiInited = false;
let gisInited = false;
let tokenClient;
let accessToken = null;
let REMOTE_GOOGLEDRIVE_FILES = [];
let appFolderId = null;
let imageFolderId = null;

// --- Initialization Functions ---

/**
 * Callback after the GAPI library is loaded.
 * Exposed globally for index.js script loading callback.
 */
_GLOBAL.gapiLoaded = function() {
	gapi.load('client', initializeGapiClient);
};

/**
 * Gives gapi the access token. Without it, Drive calls go out unsigned and Google answers 403 "Permission denied on the service."
 * @param {string|null} token The access token, or null to clear it.
 */
function setGapiToken(token) {
	_GLOBAL.gapi?.client?.setToken(token ? { access_token: token } : null);
}

/**
 * Initializes the GAPI client.
 */
async function initializeGapiClient() {
	await gapi.client.init({
		apiKey: GDRIVE_API_KEY,
		discoveryDocs: ['https://www.googleapis.com/discovery/v1/apis/drive/v3/rest'],
	});
	gapiInited = true;
	setGapiToken(accessToken); // in case sign-in finished before gapi loaded
	if (gisInited) checkGdriveSession();
}

/**
 * Callback after the GIS library is loaded.
 * Exposed globally for index.js script loading callback.
 */
_GLOBAL.gisLoaded = function() {
	const appElement = document.querySelector('#main-app');
	if (!appElement) return;
	const app = Alpine.$data(appElement);
	if (!app.GOOGLE_CLIENT_ID) {
		console.error("GOOGLE_CLIENT_ID is not configured in index.js");
		return;
	}
	tokenClient = google.accounts.oauth2.initTokenClient({
		client_id: app.GOOGLE_CLIENT_ID,
		scope: GDRIVE_SCOPES,
		callback: (tokenResponse) => {
			if (tokenResponse && tokenResponse.access_token) {
				accessToken = tokenResponse.access_token;
				setGapiToken(accessToken);
				localStorage.setItem('gdrive_access_token', accessToken);

				// Fetch user info to verify token and get user details
				fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
					headers: { 'Authorization': `Bearer ${accessToken}` }
				})
				.then(async response => {
					if (!response.ok) {
						throw new Error(`Failed to fetch user info: ${response.status}`);
					}
					return response.json();
				})
				.then(userInfo => {
					// Update the main app's state only after successful user info fetch
					const app = Alpine.$data(document.querySelector('#main-app'));
					app.gdriveStore.connected = true;
					app.gdriveStore.user = userInfo;
					app.showToast({ title: 'Connected', description: `Connected to Google Drive as ${userInfo.name}.` });

					// Trigger a sync
					if (typeof app.syncNotes === 'function') {
						app.syncNotes();
					}
				})
				.catch(error => {
					console.error("Error fetching user info:", error);
					const app = Alpine.$data(document.querySelector('#main-app'));
					app.showToast({ variant: 'error', title: 'Connection Failed', description: 'Could not retrieve user info.' });
					// Clear invalid token
					accessToken = null;
					localStorage.removeItem('gdrive_access_token');
				});

			} else {
				console.error("No access token received.");
				const app = Alpine.$data(document.querySelector('#main-app'));
				app.showToast({ variant: 'error', title: 'Connection Failed', description: 'Could not get access token from Google.' });
			}
		},
	});
	gisInited = true;
	if (gapiInited) checkGdriveSession();
};


// --- Session Management ---

/**
 * Checks for a saved session in localStorage and tries to restore it.
 * This function is called once both GAPI and GIS libraries are initialized.
 */
function checkGdriveSession() {
	const savedToken = localStorage.getItem('gdrive_access_token');
	if (savedToken) {
		accessToken = savedToken;
		setGapiToken(accessToken);
		const appElement = document.querySelector('#main-app');
		if (!appElement) return;
		const app = Alpine.$data(appElement);

		// Verify the token by fetching user info
		fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
			headers: { 'Authorization': `Bearer ${accessToken}` }
		})
		.then(response => {
			if (!response.ok) {
				if (response.status == 401) {
					_GLOBAL.signOutFromGoogleDrive();
				}
				throw new Error('Invalid or expired token.');
			}
			return response.json();
		})
		.then(userInfo => {
			// Token is valid: Update all relevant state
			app.gdriveStore.connected = true;
			app.gdriveStore.user = userInfo;
			app.showToast({ title: 'Reconnected', description: `Connected to Google Drive as ${userInfo.name}.` });
			// Trigger a silent sync
			if (typeof app.syncNotes === 'function') {
				app.syncNotes(true);
			}
		})
		.catch(error => {
			console.error("Failed to restore Google Drive session:", error.message);
		});
	}
}

// --- Google Drive API Helper Functions ---

async function callDriveApi(apiCall) {
	try {
		return await apiCall();
	} catch (err) {
		if (err.result && err.result.error && err.result.error.code === 401) {
			console.error("Google Drive API returned 401. The access token has likely expired.");
			const app = Alpine.$data(document.querySelector('#main-app'));
			if (app) {
				app.gdriveStore.connected = false;
				app.showToast({ quiet: true, title: 'Session Expired', description: 'Please connect to Google Drive again.' });
			}
			accessToken = null; // Clear the expired token
			throw new Error('Google Drive session expired. Please re-authenticate.');
		} else {
			throw err; // Re-throw other errors
		}
	}
}

/**
 * Ensures a folder structure exists and returns the ID of the leaf folder.
 * @param {string} path Hierarchical path (e.g., "2024/05/12").
 * @param {string} parentId The ID of the parent folder.
 * @returns {Promise<string>} The ID of the leaf folder.
 */
async function ensureFolder(path, parentId) {
	if (!path) return parentId;
	const parts = path.split('/').filter(p => !!p);
	let currentParentId = parentId;

	for (const part of parts) {
		const response = await gapi.client.drive.files.list({
			q: `mimeType = 'application/vnd.google-apps.folder' and name = '${part}' and '${currentParentId}' in parents and trashed = false`,
			fields: 'files(id, name)',
			spaces: 'drive',
		});

		if (response.result.files && response.result.files.length > 0) {
			currentParentId = response.result.files[0].id;
		} else {
			const fileMetadata = {
				'name': part,
				'mimeType': 'application/vnd.google-apps.folder',
				'parents': [currentParentId]
			};
			const createResponse = await gapi.client.drive.files.create({
				resource: fileMetadata,
				fields: 'id'
			});
			currentParentId = createResponse.result.id;
		}
	}
	return currentParentId;
}

/**
 * Finds a folder by name, or creates it at the top of the user's Drive.
 * @param {string} name The folder name.
 * @returns {Promise<string>} The ID of the folder.
 */
async function findOrCreateFolder(name) {
	const response = await gapi.client.drive.files.list({
		q: `mimeType = 'application/vnd.google-apps.folder' and name = '${name}' and trashed = false`,
		fields: 'files(id, name)',
		spaces: 'drive',
	});
	if (response.result.files?.length > 0) return response.result.files[0].id;

	const createResponse = await gapi.client.drive.files.create({
		resource: { name, mimeType: 'application/vnd.google-apps.folder' },
		fields: 'id'
	});
	return createResponse.result.id;
}

/**
 * Ensures the 'FeatherNote' folder exists in the user's Drive.
 * @returns {Promise<string>} The ID of the folder.
 */
async function ensureAppFolder() {
	if (appFolderId) return appFolderId;

	try {
		appFolderId = await findOrCreateFolder(APP_FOLDER_NAME);
		return appFolderId;

	} catch (err) {
		console.error("Error finding/creating app folder:", err);
		throw err;
	}
}

/**
 * Lists all files in the App Folder (FeatherNote) recursively.
 * @returns {Promise<Array>} A promise that resolves with a list of file metadata.
 */
async function listAllFilesFromGoogleDrive() {
	try {
		const rootFolderId = await callDriveApi(ensureAppFolder);
		let allFiles = [];

		async function listFolder(folderId) {
			let files = [];
			let pageToken = null;
			do {
				const response = await gapi.client.drive.files.list({
					q: `'${folderId}' in parents and trashed = false`,
					fields: 'nextPageToken, files(id, name, modifiedTime, mimeType)',
					pageSize: 100,
					pageToken: pageToken,
				});
				for (const file of response.result.files) {
					if (file.mimeType === 'application/vnd.google-apps.folder') {
						const subFiles = await listFolder(file.id);
						files = files.concat(subFiles);
					} else {
						files.push(file);
					}
				}
				pageToken = response.result.nextPageToken;
			} while (pageToken);
			return files;
		}

		allFiles = await callDriveApi(() => listFolder(rootFolderId));
		REMOTE_GOOGLEDRIVE_FILES = allFiles;
		return allFiles;
	} catch (err) {
		console.error("Error listing files recursively:", err);
		appFolderId = null; // look the folder up again next time, in case it was removed
		// DEPRECATED: return []; // sync took a failed listing for an empty Drive
		throw err;
	}
}


// --- Exported Functions (Window Attachment) ---

/**
 *  Sign in the user with Google Drive scope.
 */
_GLOBAL.signInToGoogleDrive = function() {
	if (tokenClient) {
		tokenClient.requestAccessToken({prompt: 'consent'});
	}
};

/**
 *  Sign out the user.
 */
_GLOBAL.signOutFromGoogleDrive = function() {
	localStorage.removeItem('gdrive_access_token');
	if (accessToken) {
		google.accounts.oauth2.revoke(accessToken, () => {
			console.log('Access token revoked.');
			accessToken = null;
			setGapiToken(null);
			appFolderId = null;
			imageFolderId = null;

			const app = Alpine.$data(document.querySelector('#main-app'));
			if (app.gdriveStore) {
				app.gdriveStore.connected = false;
				app.gdriveStore.user = null;
			}
		});
	}
};

/**
 * Lists all notes in Google Drive.
 * Rejects when Drive cannot be read, so sync can tell a failure from an empty Drive.
 * @returns {Promise<Array>} List of note metadata { id, updatedAt, source: 'gdrive', fileId }
 */
_GLOBAL.listNotesInGDrive = async function() {
	if (!accessToken) throw new Error(GDRIVE_NO_TOKEN_MESSAGE);
	try {
		const files = await listAllFilesFromGoogleDrive();
		// Convert to unified metadata format
		return files
			.filter(file => file.name !== 'deleted-notes.json')
			.map(file => ({
				id: file.name.replace('.json', ''),
				updatedAt: new Date(file.modifiedTime).toISOString(),
				source: 'gdrive',
				fileId: file.id
			}));
	} catch (error) {
		console.error('Error listing GDrive notes:', error);
		throw error;
	}
};

/**
 * Downloads deleted-notes.json from Google Drive.
 * @returns {Promise<Array>} A promise that resolves with the list of deleted IDs.
 */
_GLOBAL.downloadDeletedNotesFromGoogleDrive = async function() {
	if (!accessToken) throw new Error(GDRIVE_NO_TOKEN_MESSAGE);
	let body = null;
	try {
		// Try to find it in the cache first
		let file = REMOTE_GOOGLEDRIVE_FILES.find(f => f.name === 'deleted-notes.json');
		
		if (!file) {
			// If not in cache, list root folder specifically
			const rootFolderId = await callDriveApi(ensureAppFolder);
			const response = await callDriveApi(() => gapi.client.drive.files.list({
				q: `name = 'deleted-notes.json' and '${rootFolderId}' in parents and trashed = false`,
				fields: 'files(id, name, modifiedTime)', // Request modifiedTime
				spaces: 'drive',
			}));
			if (response.result.files && response.result.files.length > 0) {
				file = response.result.files[0];
			}
		}

		if (!file) return { ids: [], updatedAt: '1970-01-01T00:00:00.000Z' };

		const response = await callDriveApi(() => gapi.client.drive.files.get({
			fileId: file.id,
			alt: 'media'
		}));

		body = response.body;
		if (body) {
			const data = YAML.parse(body);
			return {
				ids: data.ids || [],
				updatedAt: data.updatedAt || new Date(file.modifiedTime).toISOString()
			};
		}
	} catch (err) {
		console.error('Error downloading deleted-notes.json from GDrive:', err);
		if (!body) throw err; // Drive failed; an unreadable file still counts as an empty list
	}
	return { ids: [], updatedAt: '1970-01-01T00:00:00.000Z' };
};

/**
 * Uploads deleted-notes.json to Google Drive.
 * @param {Array} deletedIds The list of deleted note IDs.
 */
_GLOBAL.uploadDeletedNotesToGoogleDrive = async function(deletedIds) {
	if (!accessToken) throw new Error(GDRIVE_NO_TOKEN_MESSAGE);

	try {
		const rootFolderId = await ensureAppFolder();
		const boundary = '-------314159265358979323846';
		const delimiter = "\r\n--" + boundary + "\r\n";
		const close_delim = "\r\n--" + boundary + "--";

		const metadata = {
			'name': 'deleted-notes.json',
			'mimeType': 'application/json',
			'parents': [rootFolderId]
		};

		const content = {
			ids: deletedIds,
			updatedAt: new Date().toISOString()
		};

		// Check if it already exists
		let existingFileId = REMOTE_GOOGLEDRIVE_FILES.find(f => f.name === 'deleted-notes.json')?.id;
		if (!existingFileId) {
			const response = await gapi.client.drive.files.list({
				q: `name = 'deleted-notes.json' and '${rootFolderId}' in parents and trashed = false`,
				fields: 'files(id, name)',
				spaces: 'drive',
			});
			if (response.result.files && response.result.files.length > 0) {
				existingFileId = response.result.files[0].id;
			}
		}

		const multipartRequestBody =
			delimiter +
			'Content-Type: application/json\r\n\r\n' +
			YAML.stringify(metadata) +
			delimiter +
			'Content-Type: application/json\r\n\r\n' +
			YAML.stringify(content) +
			close_delim;

		const path = existingFileId ? `/upload/drive/v3/files/${existingFileId}` : '/upload/drive/v3/files';

		await gapi.client.request({
			'path': path,
			'method': existingFileId ? 'PATCH' : 'POST',
			'params': { 'uploadType': 'multipart' },
			'headers': {
				'Content-Type': 'multipart/related; boundary="' + boundary + '"'
			},
			'body': multipartRequestBody
		});
	} catch (err) {
		console.error('Error uploading deleted-notes.json to GDrive:', err);
		throw err;
	}
};

/**
 * Downloads a note from Google Drive.
 * @param {string} fileId The ID of the file to download.
 * @param {string} noteId The expected note ID.
 * @returns {Promise<Object|null>} A promise that resolves with the note object or null.
 */
_GLOBAL.downloadNoteFromGDrive = async function(fileId, noteId) {
	try {
		const response = await callDriveApi(() => gapi.client.drive.files.get({
			fileId: fileId,
			alt: 'media'
		}));

		// Verification: Ensure the downloaded data is valid
		if (!response.body || response.body === "{}") {
			console.warn(`Downloaded file ${fileId} for note ${noteId} is empty. Skipping.`);
			return null;
		}

		const noteData = YAML.parse(response.body);

		// Verification: Ensure content property exists
		if (typeof noteData.content === 'undefined') {
			console.warn(`Downloaded note ${noteId} has no content property. Skipping.`);
			return null;
		}

		// Ensure the note object has the correct ID, overriding file content
		return { ...noteData, id: noteId };
	} catch (err) {
		console.error(`Error downloading file ${fileId} for note ${noteId}:`, err);
		throw err;
	}
};

/**
 * Uploads a note to Google Drive. Handles both creation and updates.
 * @param {Object} note The note object to upload.
 * @param {Object} remoteMeta Metadata of the remote note (optional).
 */
_GLOBAL.uploadNoteToGoogleDrive = async function(note, remoteMeta = null) {
	if (!accessToken) throw new Error(GDRIVE_NO_TOKEN_MESSAGE);

	const noteId = note.id;
	const boundary = '-------314159265358979323846';
	const delimiter = "\r\n--" + boundary + "\r\n";
	const close_delim = "\r\n--" + boundary + "--";

	const date = new Date(note.createdAt || note.updatedAt || Date.now());
	const y = date.getFullYear();
	const m = String(date.getMonth() + 1).padStart(2, '0');
	const d = String(date.getDate()).padStart(2, '0');
	const relPath = `${y}/${m}/${d}`;

	const metadata = {
		'name': `${noteId}.json`,
		'mimeType': 'application/json',
	};

	let existingFileId = remoteMeta?.fileId;
	if (!existingFileId) {
		// Fallback: try to find it in the cache of remote files
		const found = REMOTE_GOOGLEDRIVE_FILES.find(f => f.name === `${noteId}.json`);
		if (found) {
			existingFileId = found.id;
		}
	}

	// Always ensure it's in the correct hierarchical folder
	try {
		const rootFolderId = await ensureAppFolder();
		const folderId = await ensureFolder(relPath, rootFolderId);
		metadata.parents = [folderId];
	} catch (e) {
		console.error("Could not get parent folder hierarchy:", e);
		throw e;
	}

	const multipartRequestBody =
		delimiter +
		'Content-Type: application/json\r\n\r\n' +
		YAML.stringify(metadata) +
		delimiter +
		'Content-Type: application/json\r\n\r\n' +
		YAML.stringify(note) +
		close_delim;

	const path = existingFileId ? `/upload/drive/v3/files/${existingFileId}` : '/upload/drive/v3/files';

	const request = () => gapi.client.request({
		'path': path,
		'method': existingFileId ? 'PATCH' : 'POST',
		'params': { 'uploadType': 'multipart', 'addParents': metadata.parents[0] }, // addParents helps moving it if it was elsewhere
		'headers': {
			'Content-Type': 'multipart/related; boundary="' + boundary + '"'
		},
		'body': multipartRequestBody
	});

	try {
		await callDriveApi(request);
		// console.log(`Successfully uploaded note ${noteId} to GDrive in ${relPath}`);
	} catch (err) {
		console.error(`Error uploading note ${noteId} to GDrive:`, err);
		throw err;
	}
};

/**
 * Deletes a note from Google Drive.
 * @param {string} noteId The ID of the note to delete.
 * @param {Object} remoteMeta Metadata of the remote note (optional).
 */
_GLOBAL.deleteNoteFromGoogleDrive = async function(noteId, remoteMeta = null) {
	if (!accessToken) throw new Error(GDRIVE_NO_TOKEN_MESSAGE);

	let fileId = remoteMeta?.fileId;

	if (!fileId) {
		// Fallback: try to find the file in the cache
		const found = REMOTE_GOOGLEDRIVE_FILES.find(f => f.name === `${noteId}.json`);
		if (found) {
			fileId = found.id;
		} else {
			console.warn(`Skipping GDrive delete for ${noteId}: fileId not found in metadata or cache.`);
			return;
		}
	}

	try {
		await gapi.client.drive.files.delete({
			fileId: fileId
		});
		console.log(`Successfully deleted note ${noteId} from Drive.`);
	} catch (err) {
		if (err.status === 404) {
			console.log(`Note ${noteId} already deleted from Drive (404).`);
		} else {
			throw err;
		}
	}
};

// --- Images ---

/** Signed fetch for image bytes, which gapi cannot carry. Errors have the shape that callDriveApi expects. */
async function fetchFromDrive(url, options = {}) {
	const response = await fetch(url, { ...options, headers: { ...options.headers, 'Authorization': `Bearer ${accessToken}` } });
	if (response.ok) return response;
	const message = `Google Drive answered ${response.status}`;
	throw Object.assign(new Error(message), { status: response.status, result: { error: { code: response.status, message } } });
}

/**
 * Lists the images in Google Drive. Rejects when Drive cannot be read.
 * @returns {Promise<Array>} List of { id, fileId, source: 'gdrive' }
 */
_GLOBAL.listImagesInGDrive = async function() {
	if (!accessToken) throw new Error(GDRIVE_NO_TOKEN_MESSAGE);
	const images = [];
	let pageToken = null;
	do {
		const { result } = await callDriveApi(() => gapi.client.drive.files.list({
			q: "appProperties has { key='featherNoteType' and value='image' } and trashed = false",
			fields: 'nextPageToken, files(id, appProperties)',
			spaces: 'drive',
			pageSize: 1000,
			pageToken,
		}));
		images.push(...result.files.map(file => ({ id: file.appProperties.imageId, fileId: file.id, source: 'gdrive' })));
		pageToken = result.nextPageToken;
	} while (pageToken);
	return images;
};

/**
 * Uploads an image to Google Drive.
 * @param {Object} image The image record { id, blob }.
 */
_GLOBAL.uploadImageToGDrive = async function({ id, blob }) {
	if (!accessToken) throw new Error(GDRIVE_NO_TOKEN_MESSAGE);
	try {
		imageFolderId = imageFolderId || await callDriveApi(() => findOrCreateFolder(IMAGE_FOLDER_NAME));
		const mimeType = blob.type || 'application/octet-stream';
		const metadata = {
			name: `${id}.${mimeType.split('/')[1].split('+')[0]}`,
			mimeType,
			parents: [imageFolderId],
			appProperties: { featherNoteType: 'image', imageId: id },
		};
		const session = await callDriveApi(() => fetchFromDrive(DRIVE_UPLOAD_URL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json; charset=UTF-8' },
			body: JSON.stringify(metadata),
		}));
		const uploadUrl = session.headers.get('Location');
		if (!uploadUrl) throw new Error('Google Drive did not start the image upload.');
		const response = await callDriveApi(() => fetchFromDrive(uploadUrl, { method: 'PUT', body: blob }));
		if (!(await response.json()).id) throw new Error('Google Drive did not store the image.');
	} catch (err) {
		imageFolderId = null; // look the folder up again next time, in case it was removed
		throw err;
	}
};

/**
 * Downloads an image from Google Drive.
 * @param {string} fileId The ID of the Drive file.
 * @returns {Promise<Blob>}
 */
_GLOBAL.downloadImageFromGDrive = async function(fileId) {
	const response = await callDriveApi(() => fetchFromDrive(`${DRIVE_FILES_URL}/${fileId}?alt=media`));
	return response.blob();
};
