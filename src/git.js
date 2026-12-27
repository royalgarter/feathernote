_GLOBAL = _GLOBAL || (typeof window !== 'undefined' ? window : self);

// --- Git Functions (isomorphic-git) ---

// Initialize LightningFS
// Ensure this runs only once or handles re-init gracefully
const fs = new LightningFS('feathernote-fs');
const pfs = fs.promises;

// Note: isomorphic-git v1.x does not use git.plugins.set('fs', ...) or 'http'.
// Instead, we pass 'fs' and 'http' in the options object for each command.

const GIT_DIR = '/repo';

// Helper to get recursive file list
const readdirRecursive = async (dir, baseDir = dir) => {
    let results = [];
    const list = await pfs.readdir(dir);
    for (const file of list) {
        const path = `${dir}/${file}`;
        const stat = await pfs.stat(path);
        if (stat.type === 'dir') {
            results = results.concat(await readdirRecursive(path, baseDir));
        } else {
            results.push(path.replace(`${baseDir}/`, ''));
        }
    }
    return results;
};

// Helper to get git config object
const getGitConfig = (creds) => {
    const username = (creds.username || '').trim();
    const password = (creds.token || creds.password || '').trim();
    let url = (creds.repoUrl || '').trim();
    
    const config = {
        fs,
        dir: GIT_DIR,
        url: url,
        corsProxy: creds.corsProxy || 'https://cors.isomorphic-git.org',
        author: {
            name: username || 'FeatherNote User',
            email: creds.email || 'user@feathernote.app',
        },
        headers: {},
    };

    if (_GLOBAL.GitHttp) {
        config.http = _GLOBAL.GitHttp;
    }

    // Still provide onAuth and Authorization header as fallbacks
    if (password) {
        const effectiveUsername = username || 'git';
        try {
            const authString = _GLOBAL.btoa(`${effectiveUsername}:${password}`);
            config.headers['Authorization'] = `Basic ${authString}`;
        } catch (e) {}
        
        config.onAuth = async () => ({
            username: effectiveUsername,
            password: password,
        });
    }

    return config;
};

// Helper to parse Frontmatter
const parseFrontmatter = (text) => {
    const result = { metadata: {}, body: '' };
    // Regex for frontmatter - modified to handle optional body
    const match = text.match(/^---\s*[\r\n]+([\s\S]*?)[\r\n]+---\s*([\s\S]*)$/);
    
    if (match) {
        const yamlBlock = match[1];
        result.body = (match[2] || '').trim(); // Remove leading/trailing whitespace from body
        
        yamlBlock.split('\n').forEach(line => {
            const colonIndex = line.indexOf(':');
            if (colonIndex !== -1) {
                const key = line.slice(0, colonIndex).trim();
                let value = line.slice(colonIndex + 1).trim();
                
                // Basic value parsing
                if (value.startsWith('[') && value.endsWith(']')) {
                    value = value.slice(1, -1).split(',').map(v => v.trim()).filter(v => v);
                } else if (value.startsWith('"') && value.endsWith('"')) {
                    value = value.slice(1, -1);
                } else if (value.startsWith("'") && value.endsWith("'")) {
                     value = value.slice(1, -1);
                }
                
                result.metadata[key] = value;
            }
        });

        // Decode base64 body if encoded; otherwise use raw body text
        if (result.metadata.body_base64) {
            try {
                result.body = decodeURIComponent(escape(_GLOBAL.atob(result.metadata.body_base64)));
            } catch (e) {
                console.warn("GIT: Failed to decode body_base64, falling back to plain text", e);
            }
        }
    }
    return result;
};

// Helper to create Markdown with Frontmatter
const createMarkdownContent = (note) => {
    const lines = ['---'];
    lines.push(`id: ${note.id}`);
    lines.push(`title: ${note.title.replace(/:/g, '-')}`); // Basic escaping
    lines.push(`updatedAt: ${note.updatedAt}`);
    if (note.createdAt) lines.push(`createdAt: ${note.createdAt}`);
    if (note.priority) lines.push(`priority: ${note.priority}`);
    if (note.reminder) lines.push(`reminder: ${note.reminder}`);
    if (note.bodyEncoded !== undefined) lines.push(`body_encoded: ${note.bodyEncoded}`);
    if (note.isEncrypted !== undefined) lines.push(`is_encrypted: ${note.isEncrypted}`);
    
    if (note.tags && note.tags.length > 0) {
        lines.push(`tags: [${note.tags.join(', ')}]`);
    }

    if (note.content) {
        if (note.bodyEncoded === false) {
            lines.push('---');
            lines.push('');
            lines.push(note.content);
        } else {
            try {
                const b64 = _GLOBAL.btoa(unescape(encodeURIComponent(note.content)));
                lines.push(`body_base64: ${b64}`);
            } catch (e) {
                console.error("GIT: Failed to base64 encode note content", e);
            }
            lines.push('---');
        }
    } else {
        lines.push('---');
    }

    return lines.join('\n');
};

const GIT_PUSH_ATTEMPTS = 3;
const DELETED_NOTES_FILE = 'deleted-notes.json';

const commitStagedChanges = async (config) => {
    // Check for staged changes to avoid empty commits
    const matrix = await git.statusMatrix({ fs, dir: GIT_DIR });
    const hasStagedChanges = matrix.some(row => row[1] !== row[3]);

    if (hasStagedChanges) {
        try {
            const sha = await git.commit({
                ...config,
                message: `Sync from FeatherNote: ${new Date().toISOString()}`,
            });
            console.log('GIT: Committed:', sha);
        } catch (e) {
            if (e.message && (e.message.includes('nothing to commit') || e.message.includes('no changes'))) {
                console.log('GIT: Nothing to commit.');
            } else {
                throw e;
            }
        }
    } else {
        console.log('GIT: Nothing to commit (staged index matches HEAD).');
    }
};

/** Map of file path to blob id for a commit; empty without a commit. */
const listCommitFiles = async (oid) => {
    const files = new Map();
    if (!oid) return files;
    await git.walk({
        fs,
        dir: GIT_DIR,
        trees: [git.TREE({ ref: oid })],
        map: async (filepath, [entry]) => {
            if (entry && await entry.type() === 'blob') files.set(filepath, await entry.oid());
            return true; // keep walking into folders
        },
    });
    return files;
};

const readBlobBytes = async (oid) => (await git.readBlob({ fs, dir: GIT_DIR, oid })).blob;
const readBlobText = async (oid) => new TextDecoder().decode(await readBlobBytes(oid));

/** Content for a file changed on both sides: deleted ids are combined, a note keeps its newest version. */
const resolveGitConflict = async (filepath, ourOid, theirOid) => {
    const [ours, theirs] = await Promise.all([readBlobText(ourOid), readBlobText(theirOid)]);
    if (filepath === DELETED_NOTES_FILE) {
        const ids = [...new Set([...(YAML.parse(theirs)?.ids || []), ...(YAML.parse(ours)?.ids || [])])].slice(-100);
        return YAML.stringify({ ids, updatedAt: new Date().toISOString() });
    }
    const updatedAt = (text) => new Date(parseFrontmatter(text).metadata.updatedAt || 0).getTime() || 0;
    return updatedAt(ours) > updatedAt(theirs) ? ours : theirs;
};

/**
 * Fetches the remote branch and puts our unpushed changes on top of it, file by file, so nothing on the remote is lost.
 * Resolves to true when the remote had something new.
 */
const integrateRemote = async (creds) => {
    const config = getGitConfig(creds);
    const branch = creds.branch || 'main';
    await commitStagedChanges(config);
    await git.fetch({ ...config, ref: branch, singleBranch: true });

    const ourOid = await git.resolveRef({ fs, dir: GIT_DIR, ref: 'HEAD' });
    const theirOid = await git.resolveRef({ fs, dir: GIT_DIR, ref: `refs/remotes/origin/${branch}` });
    if (ourOid === theirOid) return false;

    // No common commit (for example, the remote history was rewritten): compare against nothing, so no file counts as deleted
    const [baseOid] = await git.findMergeBase({ fs, dir: GIT_DIR, oids: [ourOid, theirOid] }).catch(() => []);
    if (baseOid === theirOid) return false; // we are only ahead

    const [base, ours, theirs] = await Promise.all([baseOid, ourOid, theirOid].map(listCommitFiles));
    const writes = new Map();
    for (const [filepath, oid] of ours) {
        if (oid === base.get(filepath) || oid === theirs.get(filepath)) continue;
        const isChangedByBoth = theirs.has(filepath) && theirs.get(filepath) !== base.get(filepath);
        writes.set(filepath, isChangedByBoth ? await resolveGitConflict(filepath, oid, theirs.get(filepath)) : await readBlobBytes(oid));
    }
    const removals = [...base.keys()].filter(filepath => !ours.has(filepath) && theirs.has(filepath));

    await git.writeRef({ fs, dir: GIT_DIR, ref: `refs/heads/${branch}`, value: theirOid, force: true });
    await git.checkout({ fs, dir: GIT_DIR, ref: branch, force: true });

    for (const [filepath, content] of writes) {
        await ensureParentDirs(filepath);
        await pfs.writeFile(`${GIT_DIR}/${filepath}`, content, typeof content === 'string' ? 'utf8' : undefined);
        await git.add({ fs, dir: GIT_DIR, filepath });
    }
    for (const filepath of removals) {
        await git.remove({ fs, dir: GIT_DIR, filepath });
        await pfs.unlink(`${GIT_DIR}/${filepath}`);
    }
    await commitStagedChanges(config);
    console.log(`GIT: Took in remote changes, kept ${writes.size + removals.length} local change(s).`);
    return true;
};

/** Creates the folders above a repository file. */
const ensureParentDirs = async (filepath) => {
    let currentPath = GIT_DIR;
    for (const part of filepath.split('/').slice(0, -1)) {
        currentPath += '/' + part;
        await pfs.mkdir(currentPath).catch((mkdirErr) => {
            if (mkdirErr.code !== 'EEXIST') throw mkdirErr; // another note uploading in parallel may have created it
        });
    }
};

// --- Exported Functions ---
// Explicitly attach to window to ensure global availability across scripts

// Resolves to { pullFailed: true } when only the local, possibly outdated, copy could be used
_GLOBAL.initGit = async (creds) => {
    if (!creds.repoUrl) return;

    try {
        await pfs.mkdir(GIT_DIR);
    } catch (e) {}

    let isRepo = false;
    let remoteUrlChanged = false;
    try {
        await git.resolveRef({ fs, dir: GIT_DIR, ref: 'HEAD' });
        isRepo = true;
        
        // Check if remote URL has changed
        try {
            const remotes = await git.listRemotes({ fs, dir: GIT_DIR });
            const currentRemote = remotes.find(r => r.remote === 'origin');
            if (!currentRemote || currentRemote.url !== creds.repoUrl) {
                remoteUrlChanged = true;
                console.log('GIT: Remote URL changed, reinitializing...');
                
                // Remove old repo and clone fresh
                await pfs.rm(GIT_DIR, { recursive: true, force: true });
                await pfs.mkdir(GIT_DIR);
                isRepo = false;
            }
        } catch (e) {
            console.warn('GIT: Could not check remote URL, continuing:', e);
        }
    } catch (e) {}

    const config = getGitConfig(creds);

    if (!isRepo) {
        // Clone
        console.log('GIT: Cloning...');
        await git.clone({
            ...config,
            ref: creds.branch || 'main',
            singleBranch: true,
            depth: 1,
        });
    } else {
        // Pull
        console.log('GIT: Pulling...');
        try {
            // DEPRECATED: git.pull() gave up when two devices changed the same file
            await integrateRemote(creds);
            console.log('GIT: Pulled (and Merged)');
        } catch (e) {
            console.warn('Git pull failed (might be offline or conflict), continuing with local state:', e);
            // We continue. Synchronization will happen against local FS state.
            return { pullFailed: true };
        }
    }
};

_GLOBAL.listNotesInGit = async (creds) => {
    try {
        // Check if dir exists
        // DEPRECATED: a missing folder returned [], which looked like an empty repository
        await pfs.readdir(GIT_DIR);

        const files = await readdirRecursive(GIT_DIR);
        const notes = [];
        
        for (const file of files) {
            if (file.endsWith('.md') && !file.split('/').pop().startsWith('.')) {
                try {
                    const content = await pfs.readFile(`${GIT_DIR}/${file}`, 'utf8');
                    const stat = await pfs.stat(`${GIT_DIR}/${file}`);
                    const { metadata, body } = parseFrontmatter(content);
                    
                    // ID strategy: Metadata ID -> Filename ID
                    const id = metadata.id || file.split('/').pop().replace(/\.md$/, '');
                    
                    // Date strategy: Metadata updatedAt -> File Mtime
                    let updatedAt = metadata.updatedAt;
                    if (!updatedAt) {
                        const mDate = new Date(stat.mtimeMs);
                        if (isNaN(mDate.getTime())) {
                            console.warn(`Skipping ${file}: Invalid mtimeMs timestamp`);
                            continue;
                        }
                        updatedAt = mDate.toISOString();
                    }

                    let createdAt = metadata.createdAt;
                    if (!createdAt) {
                        const bDate = new Date(stat.birthtimeMs || stat.mtimeMs);
                        if (isNaN(bDate.getTime())) {
                            console.warn(`Skipping ${file}: Invalid birthtimeMs timestamp`);
                            continue;
                        }
                        createdAt = bDate.toISOString();
                    }

                    notes.push({
                        id: id,
                        path: file,
                        title: metadata.title || id,
                        content: body,
                        tags: metadata.tags || [],
                        updatedAt: updatedAt,
                        createdAt: createdAt,
                        reminder: metadata.reminder || null,
                        priority: metadata.priority || 0,
                        bodyEncoded: metadata.body_encoded !== 'false',
                        isEncrypted: metadata.is_encrypted === 'true',
                        source: 'git'
                    });
                } catch (readErr) {
                    console.error(`GIT: Error reading/parsing file ${file}:`, readErr.message);
                }
            }
        }
        return notes;
    } catch (err) {
        console.error('GIT: Error listing notes in git:', err);
        throw err;
    }
};

_GLOBAL.uploadNoteToGit = async (note, creds) => {
    const date = new Date(note.createdAt || note.updatedAt || Date.now());
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    const relDir = `${y}/${m}/${d}`;
    const filename = `${relDir}/${note.id}.md`;
    const content = createMarkdownContent(note);
    
    // 1. Ensure directory exists
    await ensureParentDirs(filename);

    // 2. Write to FS
    await pfs.writeFile(`${GIT_DIR}/${filename}`, content, 'utf8');
    
    // 3. Git Add
    await git.add({ fs, dir: GIT_DIR, filepath: filename });

    // 4. Backward Compatibility: Remove old flat file if it exists
    const oldFilename = `${note.id}.md`;
    if (filename !== oldFilename) {
        try {
            await pfs.stat(`${GIT_DIR}/${oldFilename}`);
            await git.remove({ fs, dir: GIT_DIR, filepath: oldFilename });
            await pfs.unlink(`${GIT_DIR}/${oldFilename}`);
            console.log(`GIT: Migrated ${oldFilename} to ${filename}`);
        } catch (e) {
            // File doesn't exist or already removed, ignore silently
        }
    }
};

_GLOBAL.deleteNoteFromGit = async (noteIdOrPath, creds) => {
    const filename = noteIdOrPath.endsWith('.md') ? noteIdOrPath : `${noteIdOrPath}.md`;
    const fullPath = `${GIT_DIR}/${filename}`;
    
    try {
        // Only attempt removal if the file exists in FS or Git index
        const status = await git.status({ fs, dir: GIT_DIR, filepath: filename });
        if (status !== 'absent' && status !== 'undefined') {
            await git.remove({ fs, dir: GIT_DIR, filepath: filename });
            console.log(`GIT: Removed ${filename} from git index`);
        }
    } catch (e) {
        // Ignore errors for already removed files
    }

    try {
        await pfs.unlink(fullPath);
    } catch (e) {
        if (e.code !== 'ENOENT') {
            throw e;
        }
    }
};

_GLOBAL.uploadDeletedNotesToGit = async (deletedIds, creds) => {
    const filename = 'deleted-notes.json';
    const content = YAML.stringify({ ids: deletedIds, updatedAt: new Date().toISOString() });

    await pfs.writeFile(`${GIT_DIR}/${filename}`, content, 'utf8');
    await git.add({ fs, dir: GIT_DIR, filepath: filename });
};

_GLOBAL.downloadDeletedNotesFromGit = async (creds) => {
    const filename = 'deleted-notes.json';
    const filepath = `${GIT_DIR}/${filename}`;
    try {
        const config = getGitConfig(creds);
        // Check if file exists in FS
        try {
            await pfs.stat(filepath);
        } catch (e) {
            // Not in FS, try to pull latest if we haven't
            // (initGit already called, but just in case)
        }

        const content = await pfs.readFile(filepath, 'utf8');
        const parsed = YAML.parse(content);
        
        // Prefer the timestamp from the file content, but fall back to file system stat
        const stat = await pfs.stat(filepath);
        return {
            ids: parsed.ids || [],
            updatedAt: parsed.updatedAt || new Date(stat.mtimeMs).toISOString()
        };
    } catch (e) {
        return { ids: [], updatedAt: '1970-01-01T00:00:00.000Z' };
    }
};

_GLOBAL.finishGitSync = async (creds) => {
    if (!creds.repoUrl) return;

    try {
        const config = getGitConfig(creds);
        const remoteRef = creds.branch || 'main';

        await commitStagedChanges(config);

        // Push. When the remote moved on, take its changes in and try again.
        // DEPRECATED: the last fallback was a force push, which erased notes pushed from other devices
        const pushOptions = { ...config, url: creds.repoUrl, ref: remoteRef };
        for (let attempt = 1; ; attempt++) {
            try {
                console.log('GIT: Pushing...');
                await git.push(pushOptions);
                console.log('GIT: Pushed successfully.');
                break;
            } catch (pushErr) {
                if (attempt === GIT_PUSH_ATTEMPTS) throw pushErr;
                console.warn('GIT: Push failed, taking in remote changes and retrying:', pushErr);
                const isIntegrated = await integrateRemote(creds);
                if (!isIntegrated) throw pushErr; // nothing new on the remote, so the push failed for another reason
            }
        }
    } catch (e) {
        if (e.code === 'MissingName') {
             console.error('GIT: Git Commit Failed: Missing Author Name/Email');
        } else {
            console.error('GIT: Git Sync Error:', e);
        }
        throw e;
    }
};