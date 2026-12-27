_GLOBAL = _GLOBAL || (typeof window !== 'undefined' ? window : self);

// --- S3 Functions (Client-side AWS SDK v2) ---
// Assumes AWS SDK is loaded globally or loaded dynamically
const getS3Client = async (creds) => {
	if (!self.AWS && typeof loadScript === 'function') {
		try {
			await loadScript('/libs/aws-sdk-2.1692.0.min.js', 'aws-sdk-js');
		} catch (e) {
			console.error('Failed to load AWS SDK', e);
			throw new Error('AWS SDK failed to load. Check your connection.');
		}
	}

	const maxWaitTime = 5000; // Reduced wait time since we use loadScript
	const interval = 500;
	let elapsedTime = 0;

	while (!self.AWS && elapsedTime < maxWaitTime) {
		await new Promise(resolve => setTimeout(resolve, interval));
		elapsedTime += interval;
	}

	if (!self.AWS) {
		throw new Error('AWS SDK failed to load.');
	}

	// The AWS object will be in the global scope (window or self)
	return new self.AWS.S3({
		region: creds.region || 'us-east-1',
		endpoint: creds.endpoint,
		accessKeyId: creds.accessKeyId,
		secretAccessKey: creds.secretAccessKey,
		s3ForcePathStyle: !!creds.endpoint,
		signatureVersion: 'v4',
	});
};

const getS3ObjectKey = (noteId, creds) => {
	const path = creds.subfolder ? `${creds.subfolder.replace(/\/$/, '')}/` : '';
	return (noteId?.includes?.('images/') || noteId?.includes?.('.html')) ? `${path}${noteId}` : `${path}${noteId}.json` ;
};

const getNoteIdFromKey = (key, prefix) => {
	const stripped = key.startsWith(prefix) ? key.slice(prefix.length) : key;
	return stripped.replace(/\\.json$/, '');
};

const topLevelDatePathForNote = (note) => {
	const d = new Date(note.updatedAt || note.createdAt || Date.now());
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${y}/${m}/${day}/${note.id}.json`;
};

const uploadNoteToS3 = async (note, creds) => {
	if (!creds?.secretAccessKey) return;

	const s3 = await getS3Client(creds);
	const body = note.html || YAML.stringify(note);

	const date = new Date(note.createdAt || note.updatedAt || Date.now());
	const y = date.getFullYear();
	const m = String(date.getMonth() + 1).padStart(2, '0');
	const d = String(date.getDate()).padStart(2, '0');
	const relPath = `${y}/${m}/${d}/${note.id}`;

	const key = getS3ObjectKey(relPath + (note.html ? '.html' : ''), creds);

	const params = {
		Bucket: creds.bucket,
		Key: key,
		Body: body,
		ContentType: note.html ? 'text/html' : 'application/json',
	};

	await s3.upload(params).promise();

	// Migration: Remove old flat file if it exists
	const oldKey = getS3ObjectKey(note.id + (note.html ? '.html' : ''), creds);
	if (key !== oldKey) {
		try {
			await s3.deleteObject({ Bucket: creds.bucket, Key: oldKey }).promise();
			console.log(`S3: Migrated ${oldKey} to ${key}`);
		} catch (e) {
			// ignore if it didn't exist
		}
	}
};

const listNotesInS3 = async (creds) => {
	if (!creds?.secretAccessKey) return [];

	const s3 = await getS3Client(creds);
	const prefix = creds.subfolder ? `${creds.subfolder.replace(/\/$/, '')}/` : '';
	let allNoteMetadata = [];
	let continuationToken = undefined;

	do {
		const params = {
			Bucket: creds.bucket,
			Prefix: prefix,
			ContinuationToken: continuationToken,
		};

		try {
			const data = await s3.listObjectsV2(params).promise();
			const s3NoteMetadata = data.Contents?.map(item => {
				if (!item.Key || item.Key.endsWith('/') || item.Key.includes('/images/') || !item.Key.includes('.json') || item.Key.endsWith('deleted-notes.json')) return null;

				const relativeKey = item.Key.replace(prefix, '').replace('.json', '');
				return {
					id: relativeKey.split('/').pop(),
					path: relativeKey,
					updatedAt: item.LastModified,
					source: 's3'
				};
			}).filter(item => !!item) || [];

			allNoteMetadata = allNoteMetadata.concat(s3NoteMetadata);
			continuationToken = data.NextContinuationToken;
		} catch (err) {
			console.error("S3 List Error:", err);
			throw new Error(`Failed to list notes in S3: ${err.code} - ${err.message}`);
		}
	} while (continuationToken);

	return allNoteMetadata;
};

const listLatestS3NoteMetadatas = async (creds, limit = 10) => {
	if (!creds?.secretAccessKey) return [];
	const s3 = await getS3Client(creds);
	const prefix = creds.subfolder ? `${creds.subfolder.replace(/\/$/, '')}/` : '';
	const seen = new Set();
	const latest = [];

	do {
		const params = {
			Bucket: creds.bucket,
			Prefix: prefix,
			ContinuationToken: undefined,
			MaxKeys: Math.max(limit, 100)
		};

		try {
			const data = await s3.listObjectsV2(params).promise();
			const candidates = (data.Contents || [])
				.filter(item => item.Key && !item.Key.endsWith('/') && !item.Key.includes('/images/') && item.Key.includes('.json') && !item.Key.endsWith('deleted-notes.json'))
				.map(item => ({
					id: getNoteIdFromKey(item.Key, prefix),
					path: item.Key.replace(prefix, ''),
					updatedAt: item.LastModified,
					source: 's3'
				}));

		for (const c of candidates) {
			if (seen.has(c.id)) continue;
			seen.add(c.id);
			latest.push(c);
		}

		latest.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
		if (latest.length > limit) latest.length = limit;

		continuationToken = data.NextContinuationToken;
		if (!continuationToken || latest.length >= limit) break;
	} catch (err) {
			console.error('S3 latest list error:', err);
			throw new Error(`Failed to list latest notes in S3: ${err.code || err.message}`);
		}
	} while (continuationToken);
	return latest;
};

const downloadNoteFromS3 = async (noteOrId, creds) => {
	if (!creds?.secretAccessKey) return;

	const s3 = await getS3Client(creds);
	const id = typeof noteOrId === 'string' ? noteOrId : noteOrId.id;
	let key = getS3ObjectKey(noteOrId.path || noteOrId, creds);
	
	const params = {
		Bucket: creds.bucket,
		Key: key,
	};

	try {
		const data = await s3.getObject(params).promise();
		if (data?.Body) {
			const str = (new TextDecoder()).decode(data.Body);
			return YAML.parse(str);
		}
	} catch (err) {
		// If it failed and we didn't try the flat ID yet, try it
		const flatKey = getS3ObjectKey(id, creds);
		if (key !== flatKey) {
			const flatParams = { Bucket: creds.bucket, Key: flatKey };
			const data = await s3.getObject(flatParams).promise();
			if (data?.Body) {
				const str = (new TextDecoder()).decode(data.Body);
				return YAML.parse(str);
			}
		}
		throw err;
	}
	throw new Error('Downloaded note has no body');
};

const downloadLatestNotesFromS3 = async (metadatas, creds) => {
	if (!creds?.secretAccessKey || !metadatas?.length) return [];
	const s3 = await getS3Client(creds);
	const prefix = creds.subfolder ? `${creds.subfolder.replace(/\/$/, '')}/` : '';

	const getKeyForMeta = (meta) => {
		if (meta.path && !meta.path.endsWith('.json')) return `${prefix}${meta.path}`;
		if (meta.path) return `${prefix}${meta.path}`;
		return `${prefix}${topLevelDatePathForNote(meta)}`;
	};

	const promises = metadatas.map(async (meta) => {
		const key = getKeyForMeta(meta);
		try {
			const data = await s3.getObject({ Bucket: creds.bucket, Key: key }).promise();
			if (!data?.Body) return null;
			const note = YAML.parse((new TextDecoder()).decode(data.Body));
			if (note && note.id) return note;
			return null;
		} catch (err) {
			const fallbackKey = `${prefix}${topLevelDatePathForNote(meta)}`;
			if (key !== fallbackKey) {
				try {
					const data = await s3.getObject({ Bucket: creds.bucket, Key: fallbackKey }).promise();
					if (!data?.Body) return null;
					const note = YAML.parse((new TextDecoder()).decode(data.Body));
					if (note && note.id) return note;
				} catch (fallbackErr) {
					return null;
				}
			}
			return null;
		}
	});

	const results = await Promise.allSettled(promises);
	return results
		.filter((r) => r.status === 'fulfilled' && r.value != null)
		.map((r) => r.value);
};

const getNoteMetadataFromS3 = async (noteOrId, creds) => {
	try {
		if (!creds?.secretAccessKey) return;

		const s3 = await getS3Client(creds);
		const id = typeof noteOrId === 'string' ? noteOrId : noteOrId.id;
		let key = getS3ObjectKey(noteOrId.path || noteOrId, creds);

		if (key.endsWith('deleted-notes.json')) return null;

		const params = {
			Bucket: creds.bucket,
			Key: key,
		};

		try {
			const data = await s3.headObject(params).promise();
			return {
				lastModified: data.LastModified,
				source: 's3'
			};
		} catch (err) {
			const flatKey = getS3ObjectKey(id, creds);
			if (key !== flatKey) {
				const data = await s3.headObject({ Bucket: creds.bucket, Key: flatKey }).promise();
				return {
					lastModified: data.LastModified,
					source: 's3'
				};
			}
			throw err;
		}
	} catch (error) {
		if (error.code === 'NotFound' || error.name === 'NotFound') {
			return null;
		}
		console.error(`S3 HeadObject Error for note:`, error);
		throw new Error(`Failed to get note metadata from S3: ${error.code || error.message}`);
	}
};

const deleteNoteFromS3 = async (noteOrId, creds) => {
	if (!creds?.secretAccessKey) return;

	const s3 = await getS3Client(creds);
	const id = typeof noteOrId === 'string' ? noteOrId : noteOrId.id;
	const key = getS3ObjectKey(noteOrId.path || noteOrId, creds);
	
	await s3.deleteObject({ Bucket: creds.bucket, Key: key }).promise();

	// Also try deleting the flat one just in case (backward compatibility)
	const flatKey = getS3ObjectKey(id, creds);
	if (key !== flatKey) {
		try {
			await s3.deleteObject({ Bucket: creds.bucket, Key: flatKey }).promise();
		} catch (e) {}
	}
};

const deleteNotesFromS3Bulk = async (notesOrIds, creds) => {
	if (!creds?.secretAccessKey || !notesOrIds || notesOrIds.length === 0) return;

	const s3 = await getS3Client(creds);
	const keysToDelete = new Set();

	notesOrIds.forEach(noteOrId => {
		const id = typeof noteOrId === 'string' ? noteOrId : noteOrId.id;
		const key = getS3ObjectKey(noteOrId.path || noteOrId, creds);
		keysToDelete.add(key);

		const flatKey = getS3ObjectKey(id, creds);
		if (key !== flatKey) {
			keysToDelete.add(flatKey);
		}
	});

	if (keysToDelete.size === 0) return;

	const params = {
		Bucket: creds.bucket,
		Delete: {
			Objects: Array.from(keysToDelete).map(key => ({ Key: key })),
			Quiet: true
		}
	};

	try {
		const result = await s3.deleteObjects(params).promise();
		const failed = result?.Errors?.[0]; // S3 answers 200 even when it could not delete some objects
		if (failed) throw Object.assign(new Error(`${failed.Key}: ${failed.Message}`), { code: failed.Code });
		console.log(`S3 Bulk: Deleted ${keysToDelete.size} objects from S3 successfully.`);
	} catch (err) {
		console.error("S3 Bulk Delete Error:", err);
		throw new Error(`Failed to perform bulk delete in S3: ${err.code} - ${err.message}`);
	}
};

// --- S3 Functions for Images ---
const getImageS3ObjectKey = (imageId, imageType, creds) => {
	const path = creds.subfolder ? `${creds.subfolder.replace(/\/$/, '')}/` : '';
	const extension = imageType.split('/')[1] || 'bin';
	return `${path}images/${imageId}.${extension}`;
};

const uploadImageToS3 = async (imageRecord, creds) => {
	if (!creds?.secretAccessKey) return;

	const s3 = await getS3Client(creds);
	const key = getImageS3ObjectKey(imageRecord.id, imageRecord.blob.type, creds);

	const params = {
		Bucket: creds.bucket,
		Key: key,
		Body: imageRecord.blob,
		ContentType: imageRecord.blob.type,
	};
	await s3.upload(params).promise();
};

const downloadImageFromS3 = async (imageId, creds) => {
	if (!creds?.secretAccessKey) return;

	const s3 = await getS3Client(creds);
	const prefix = `${creds.subfolder ? `${creds.subfolder.replace(/\/$/, '')}/` : ''}images/${imageId}`;

	try {
		const listParams = {
			Bucket: creds.bucket,
			Prefix: prefix,
			MaxKeys: 1,
		};
		const listData = await s3.listObjectsV2(listParams).promise();

		if (listData.Contents && listData.Contents.length > 0) {
			const exactKey = listData.Contents[0].Key;
			const getParams = {
				Bucket: creds.bucket,
				Key: exactKey,
			};
			const data = await s3.getObject(getParams).promise();

			if (data?.Body) {
				const contentType = data.ContentType || 'application/octet-stream';
				return new Blob([data.Body], { type: contentType });
			} else {
				throw new Error('Downloaded image has no body');
			}
		} else {
			throw new Error(`Image with ID ${imageId} not found in S3.`);
		}
	} catch (error) {
		console.error(`S3 Download Error for image ${imageId}:`, error);
		throw new Error(`Failed to download image from S3: ${error.code || error.message}`);
	}
};

const listImagesInS3 = async (creds) => {
	if (!creds?.secretAccessKey) return [];

	const s3 = await getS3Client(creds);
	const prefix = `${creds.subfolder ? `${creds.subfolder.replace(/\/$/, '')}/` : ''}images/`;
	let allImageMetadata = [];
	let continuationToken = undefined;

	// 1. Fetch from S3
	do {
		const params = {
			Bucket: creds.bucket,
			Prefix: prefix,
			ContinuationToken: continuationToken,
		};

		try {
			const data = await s3.listObjectsV2(params).promise();
			const s3ImageMetadata = data.Contents?.map(item => {
				if (!item.Key || item.Key.endsWith('/')) return null;

				return {
					id: item.Key.replace(prefix, '').split('.')[0],
					lastModified: item.LastModified,
					source: 's3'
				};
			}).filter(item => !!item) || [];

			allImageMetadata = allImageMetadata.concat(s3ImageMetadata);
			continuationToken = data.NextContinuationToken;
		} catch (err) {
			console.error("S3 List Images Error:", err);
			throw new Error(`Failed to list images in S3: ${err.code} - ${err.message}`);
		}
	} while (continuationToken);

	return allImageMetadata;
};

const deleteImageFromS3 = async (imageId, creds) => {
	if (!creds?.secretAccessKey) return;

	const s3 = await getS3Client(creds);
	const prefix = `${creds.subfolder ? `${creds.subfolder.replace(/\/$/, '')}/` : ''}images/${imageId}`;

	try {
		const listParams = {
			Bucket: creds.bucket,
			Prefix: prefix,
			MaxKeys: 1,
		};
		const listData = await s3.listObjectsV2(listParams).promise();

		if (listData.Contents && listData.Contents.length > 0) {
			const exactKey = listData.Contents[0].Key;
			const deleteParams = {
				Bucket: creds.bucket,
				Key: exactKey,
			};
			await s3.deleteObject(deleteParams).promise();
		} else {
			console.log(`Image with ID ${imageId} not found in S3 for deletion.`);
		}
	} catch (error) {
		console.error(`S3 Delete Error for image ${imageId}:`, error);
		throw new Error(`Failed to delete image from S3: ${error.code || error.message}`);
	}
};

const uploadDeletedNotesToS3 = async (deletedIds, creds) => {
	if (!creds?.secretAccessKey) return;

	const s3 = await getS3Client(creds);
	const path = creds.subfolder ? `${creds.subfolder.replace(/\/$/, '')}/` : '';
	const key = `${path}deleted-notes.json`;

	const params = {
		Bucket: creds.bucket,
		Key: key,
		Body: YAML.stringify({ ids: deletedIds, updatedAt: new Date().toISOString() }),
		ContentType: 'application/json',
	};

	await s3.upload(params).promise();
};

const downloadDeletedNotesFromS3 = async (creds) => {
	if (!creds?.secretAccessKey) return { ids: [], updatedAt: '1970-01-01T00:00:00.000Z' };

	const s3 = await getS3Client(creds);
	const path = creds.subfolder ? `${creds.subfolder.replace(/\/$/, '')}/` : '';
	const key = `${path}deleted-notes.json`;

	const params = {
		Bucket: creds.bucket,
		Key: key,
	};

	try {
		const data = await s3.getObject(params).promise();
		if (data?.Body) {
			const str = (new TextDecoder()).decode(data.Body);
			const parsed = YAML.parse(str);
			// Return the full object including the updatedAt from the file content
			return {
				ids: parsed.ids || [],
				updatedAt: parsed.updatedAt || new Date(data.LastModified).toISOString()
			};
		}
	} catch (err) {
		if (err.code === 'NoSuchKey' || err.name === 'NoSuchKey') {
			return { ids: [], updatedAt: '1970-01-01T00:00:00.000Z' };
		}
		throw err;
	}
	return { ids: [], updatedAt: '1970-01-01T00:00:00.000Z' };
};

const getPresignedUrl = async (note, creds) => {
	if (!creds?.secretAccessKey) return;

	const s3 = await getS3Client(creds);
	const date = new Date(note.createdAt || note.updatedAt || Date.now());
	const y = date.getFullYear();
	const m = String(date.getMonth() + 1).padStart(2, '0');
	const d = String(date.getDate()).padStart(2, '0');
	const relPath = note.path || `${y}/${m}/${d}/${note.id}`;

	const key = getS3ObjectKey(relPath + (note.html ? '.html' : ''), creds);
	const params = {
		Bucket: creds.bucket,
		Key: key,
		Expires: 60 * 60 * 24 * 7, // 7 days
	};

	return s3.getSignedUrlPromise('getObject', params);
};

// Export to window/self for access from other scripts
_GLOBAL.uploadNoteToS3 = uploadNoteToS3;
_GLOBAL.listNotesInS3 = listNotesInS3;
_GLOBAL.downloadNoteFromS3 = downloadNoteFromS3;
_GLOBAL.getNoteMetadataFromS3 = getNoteMetadataFromS3;
_GLOBAL.deleteNoteFromS3 = deleteNoteFromS3;
_GLOBAL.deleteNotesFromS3Bulk = deleteNotesFromS3Bulk;
_GLOBAL.uploadImageToS3 = uploadImageToS3;
_GLOBAL.downloadImageFromS3 = downloadImageFromS3;
_GLOBAL.listImagesInS3 = listImagesInS3;
_GLOBAL.deleteImageFromS3 = deleteImageFromS3;
_GLOBAL.uploadDeletedNotesToS3 = uploadDeletedNotesToS3;
_GLOBAL.downloadDeletedNotesFromS3 = downloadDeletedNotesFromS3;
_GLOBAL.getPresignedUrl = getPresignedUrl;
_GLOBAL.listLatestS3NoteMetadatas = listLatestS3NoteMetadatas;
_GLOBAL.downloadLatestNotesFromS3 = downloadLatestNotesFromS3;
