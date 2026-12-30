/* Shared server transport. Credentials and catalog data are never persisted here. */
(function (root) {
    'use strict';
    class CatalogClient extends EventTarget {
        constructor(options = {}) {
            super();
            this.native = options.native === true;
            this.mode = this.native ? 'remote' : 'web';
            this.origin = options.origin || root.location?.origin || '';
            this.base = this.native ? '' : this.origin;
            this.localCatalogIdentity = null;
            this.catalogLabel = '';
            this.transport = options.fetch || root.fetch.bind(root);
            this.token = null;
            this.info = null;
            this.caller = null;
            this.authStatus = null;
            this.loginStatus = null;
            this.sessionStatus = null;
            this.passwordAuthenticated = false;
            this.state = 'disconnected';
            this.message = 'Choose a server to connect.';
            this.generation = 0;
            this.requests = new Set();
            this.objectURLs = new Map();
            this.failedImages = new WeakMap();
            this.imageQueue = [];
            this.activeImageLoads = 0;
            this.activePriorityImageLoads = 0;
        }

        static normalizeServer(value) {
            const url = new URL(String(value).trim());
            const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
            if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
                throw new Error('Use an HTTPS server address. HTTP is only allowed for local development.');
            }
            if (url.username || url.password || url.search || url.hash) {
                throw new Error('The server address cannot contain credentials, a query, or a fragment.');
            }
            return url.href.replace(/\/+$/, '').replace(/\/api$/, '');
        }

        setServer(value) {
            if (!this.native) throw new Error('The website uses its own server.');
            const base = CatalogClient.normalizeServer(value);
            this.clear();
            this.mode = 'remote';
            this.base = base;
            this.catalogLabel = base;
        }

        setLocalConnection(connection, recovering = false) {
            if (!this.native || !connection || connection.mode !== 'local' ||
                !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(connection.base) || !connection.token) {
                throw new Error('Invalid native local catalog connection.');
            }
            const identity = typeof connection.catalog_id === 'string' &&
                /^local:(?:windows:[a-f0-9]{64}|android:[a-f0-9-]{36})$/.test(connection.catalog_id)
                ? connection.catalog_id : null;
            // Keep the editor only when the native bridge reopens the same managed catalog.
            if (recovering && identity && this.mode === 'local' && this.catalogIdentity === identity) {
                this.resetSession();
            } else this.clear();
            this.mode = 'local';
            this.base = connection.base;
            this.token = connection.token;
            this.localCatalogIdentity = identity;
            this.catalogLabel = connection.catalog_label || 'Helyi katalógus';
        }

        get catalogIdentity() { return this.mode === 'local' ? this.localCatalogIdentity : this.base; }

        resetSession() {
            this.generation++;
            this.caller = null;
            this.authStatus = null;
            this.loginStatus = null;
            this.sessionStatus = null;
            this.passwordAuthenticated = false;
            for (const request of this.requests) request.abort();
            this.requests.clear();
            for (const url of this.objectURLs.values()) URL.revokeObjectURL(url);
            this.objectURLs.clear();
            this.failedImages = new WeakMap();
            this.token = null;
            this.info = null;
        }

        clear() {
            this.resetSession();
            this.localCatalogIdentity = null;
            this.catalogLabel = '';
            this.setState('disconnected', 'Disconnected.');
        }

        setState(state, message) {
            this.state = state;
            this.message = message;
            if (state !== 'ready') {
                for (const job of this.imageQueue.splice(0)) job.resolve(null);
            }
            this.dispatchEvent(new Event('statechange'));
        }

        url(path) {
            if (!this.base) throw new Error('Choose a server first.');
            if (!/^\/(api\/|media\/)/.test(path) || /[\\\r\n]/.test(path)) {
                throw new Error('Invalid catalog request path.');
            }
            const result = new URL(this.base + path);
            const base = new URL(this.base);
            if (result.origin !== base.origin || !result.pathname.startsWith(base.pathname.replace(/\/$/, '') + '/')) {
                throw new Error('The request must stay on the selected server.');
            }
            return result.href;
        }

        async fetch(path, options = {}) {
            const bulkRead = this.mode === 'remote' && (options.method || 'GET').toUpperCase() === 'GET' &&
                (path === '/api/items' || path === '/api/people');
            const { quiet = false, background = false, timeout = bulkRead ? 120000 : 30000, onProgress, ...init } = options;
            const controller = new AbortController();
            const epoch = this.generation;
            let rejectAbort;
            const aborted = new Promise((_, reject) => { rejectAbort = reject; });
            aborted.catch(() => {}); // Also handle a synchronous transport/path failure after cancellation.
            const onAbort = () => rejectAbort(new DOMException('Request aborted', 'AbortError'));
            controller.signal.addEventListener('abort', onAbort, { once: true });
            const abort = () => controller.abort();
            if (init.signal?.aborted) controller.abort();
            init.signal?.addEventListener('abort', abort, { once: true });
            // Give large remote lists time to transfer, while bounding both stalls and total duration.
            const timer = setTimeout(abort, timeout);
            let stall = bulkRead ? setTimeout(abort, 45000) : undefined;
            const progress = bytes => {
                if (bulkRead) {
                    clearTimeout(stall);
                    stall = setTimeout(abort, 30000);
                }
                onProgress?.(bytes);
            };
            this.requests.add(controller);
            const headers = new Headers(init.headers);
            if (this.native && this.token) headers.set('Authorization', `Bearer ${this.token}`);
            try {
                const response = await Promise.race([this.transport(this.url(path), {
                    ...init, headers, signal: controller.signal,
                    credentials: this.native ? 'omit' : 'same-origin',
                    redirect: 'error', cache: 'no-store',
                }), aborted]);
                // Keep cancellation and the deadline active until the entire body arrives.
                // Returning a buffered Response preserves existing json()/blob() callers.
                if (bulkRead) progress(0);
                const body = await this.readBody(response, aborted, progress);
                if (epoch !== this.generation) throw new DOMException('Connection changed', 'AbortError');
                if (response.status === 401 && !quiet) {
                    this.token = null;
                    this.setState('authentication', 'Your session has ended. Sign in to continue.');
                }
                if (response.status >= 500 && this.mode !== 'local' && !quiet && !background) {
                    this.setState('unavailable', 'The server could not complete the request. Retry the connection.');
                }
                return new Response(body, {
                    status: response.status, statusText: response.statusText, headers: response.headers,
                });
            } catch (error) {
                if (epoch === this.generation && !quiet && !background && !init.signal?.aborted) {
                    const write = !['GET', 'HEAD'].includes((init.method || 'GET').toUpperCase());
                    this.setState('unavailable', error instanceof RangeError ? error.message : write
                        ? 'Connection interrupted. This change may have reached the server. Reconnect and check the catalog before repeating it.'
                        : 'Cannot reach the server. Check your connection or server settings, then retry.');
                }
                throw error;
            } finally {
                clearTimeout(timer);
                clearTimeout(stall);
                controller.signal.removeEventListener('abort', onAbort);
                init.signal?.removeEventListener('abort', abort);
                this.requests.delete(controller);
            }
        }

        async readBody(response, aborted, progress) {
            if (!response.body) return null;
            const reader = response.body.getReader();
            const chunks = [];
            let size = 0;
            // Bound buffered responses (catalog JSON, search results and cover images).
            const maxBytes = 64 * 1024 * 1024;
            try {
                while (true) {
                    const { done, value } = await Promise.race([reader.read(), aborted]);
                    if (done) break;
                    size += value.byteLength;
                    if (size > maxBytes) throw new RangeError('The server response exceeds the 64 MiB client limit.');
                    chunks.push(value);
                    progress?.(size);
                }
                return new Blob(chunks);
            } catch (error) {
                // Cancellation must not wait for an unresponsive stream producer.
                reader.cancel().catch(() => {});
                throw error;
            } finally {
                reader.releaseLock();
            }
        }

        async connect(password = '') {
            // An explicit reconnect supersedes unfinished work while retaining its session.
            const epoch = ++this.generation;
            this.caller = null;
            this.authStatus = null;
            this.loginStatus = null;
            this.sessionStatus = null;
            this.passwordAuthenticated = false;
            for (const request of this.requests) request.abort();
            this.requests.clear();
            this.failedImages = new WeakMap();
            const current = () => epoch === this.generation;
            this.setState('connecting', 'Checking the server…');
            try {
                const response = await this.fetch('/api/server-info', { quiet: true, timeout: 10000 });
                if (!current()) return false;
                if (response.status === 404 || response.status === 405) {
                    this.setState('incompatible', 'This server does not support remote clients yet. Update the Media Catalog server.');
                    return false;
                }
                if (!response.ok) throw new Error('The server is unavailable.');
                let info;
                try { info = await response.json(); }
                catch (_) {
                    if (current()) this.setState('incompatible', 'This address does not provide a compatible Media Catalog server.');
                    return false;
                }
                if (!current()) return false;
                this.info = info;
                if (this.info.product !== 'media-catalog' || this.info.api_version !== 1) {
                    this.setState('incompatible', 'This server version is not compatible with this app. Update the server or app.');
                    return false;
                }
                if (this.native && this.mode !== 'local' && !this.info.remote_enabled) {
                    this.setState('configuration', 'Remote access is not configured on this server. Set an owner password on the server first.');
                    return false;
                }
                if (this.info.auth_required) {
                    if (password) {
                        const login = await this.fetch('/api/auth/login', {
                            method: 'POST', quiet: true,
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ password, client: this.native ? 'native' : 'web' }),
                        });
                        if (!current()) return false;
                        this.loginStatus = login.status;
                        if (!login.ok) {
                            this.authStatus = login.status;
                            this.token = null;
                            this.setState('authentication', login.status === 429
                                ? 'Too many sign-in attempts. Wait a few minutes before trying again.'
                                : 'Sign-in failed. Check your password and try again.');
                            return false;
                        }
                        if (this.native) {
                            const body = await login.json();
                            if (!current()) return false;
                            if (typeof body.token !== 'string' || !body.token) throw new Error('Invalid sign-in response.');
                            this.token = body.token;
                        }
                    }
                    const session = await this.fetch('/api/auth/session', { quiet: true, timeout: 10000 });
                    if (!current()) return false;
                    this.sessionStatus = session.status;
                    if (!session.ok) {
                        this.authStatus = session.status;
                        this.token = null;
                        this.setState('authentication', 'Enter your owner password to connect.');
                        return false;
                    }
                    const sessionBody = await session.json();
                    if (!current()) return false;
                    this.caller = sessionBody?.caller || null;
                    this.passwordAuthenticated = Boolean(password);
                }
                this.setState('ready', 'Connected');
                return true;
            } catch (error) {
                if (current()) this.setState('unavailable', error instanceof RangeError ? error.message : 'Cannot connect. Check the server address and your network, and make sure the server is running with a valid HTTPS certificate.');
                return false;
            }
        }

        async logout() {
            try {
                const response = await this.fetch('/api/auth/logout', { method: 'POST', quiet: true, timeout: 5000 });
                if (!response.ok && response.status !== 401) throw new Error('Sign-out was not confirmed by the server.');
            }
            finally { this.clear(); }
        }

        prepareUpload(xhr, path) {
            const epoch = this.generation;
            xhr.open('POST', this.url(path));
            xhr.withCredentials = false;
            if (this.native && this.token) xhr.setRequestHeader('Authorization', `Bearer ${this.token}`);
            this.requests.add(xhr);
            xhr.addEventListener('loadend', () => this.requests.delete(xhr));
            xhr.addEventListener('load', () => {
                if (epoch !== this.generation) return;
                if (xhr.status === 401) {
                    this.token = null;
                    this.setState('authentication', 'Your session has ended. Sign in again.');
                } else if (xhr.status >= 500) {
                    this.setState('unavailable', 'The server could not finish the import. Check the catalog before repeating it.');
                }
            });
            for (const event of ['error', 'timeout']) xhr.addEventListener(event, () => {
                if (epoch !== this.generation) return;
                this.setState('unavailable', 'Import connection interrupted. Some items may already be saved. Reconnect and check before importing again.');
            });
        }

        mediaPath(value) {
            const segments = String(value).replace(/^\/+/, '').split('/');
            if (segments.some(part => !part || part === '.' || part === '..' || part.includes('\\'))) {
                throw new Error('Invalid media path.');
            }
            return '/media/' + segments.map(encodeURIComponent).join('/');
        }

        async loadImage(img, priority = false) {
            const key = img.getAttribute('data-catalog-media');
            if (this.state !== 'ready' || !key || img.dataset.mediaLoading || img.dataset.mediaLoaded === key || this.failedImages.get(img) === key) return;
            img.dataset.mediaLoading = 'true';
            const epoch = this.generation;
            let release;
            try {
                release = await new Promise(resolve => {
                    this.imageQueue.push({ img, key, epoch, priority, resolve });
                    this.pumpImageQueue();
                });
                if (!release || epoch !== this.generation || this.state !== 'ready' ||
                    !img.isConnected || img.getAttribute('data-catalog-media') !== key) return;
                // A slow/missing cover must not hide the catalog or ask for a
                // password again. A real 401 still invalidates the session.
                const scoped = img.dataset.coverContent;
                if (scoped && !/^\/api\/items\/[1-9]\d*\/covers\/[a-zA-Z0-9-]+\/content$/.test(scoped)) {
                    throw new Error('Invalid item cover path');
                }
                const response = await this.fetch(scoped || this.mediaPath(key), { background: true });
                if (!response.ok) throw new Error('Image unavailable');
                const blob = await response.blob();
                if (epoch !== this.generation || !img.isConnected) return;
                if (!blob.type.startsWith('image/')) throw new Error('Invalid image');
                const url = URL.createObjectURL(blob);
                const old = this.objectURLs.get(img);
                if (old) URL.revokeObjectURL(old);
                this.objectURLs.set(img, url);
                img.onload = () => {
                    if (epoch !== this.generation || !img.isConnected || img.getAttribute('data-catalog-media') !== key) return;
                    img.dataset.mediaReady = 'true';
                    const pending = img.previousElementSibling;
                    if (pending?.classList.contains('catalog-cover-pending')) pending.hidden = true;
                };
                img.src = url;
                img.dataset.mediaLoaded = key;
            } catch (_) {
                if (epoch === this.generation) {
                    this.failedImages.set(img, key);
                    img.alt = 'Cover unavailable';
                }
            } finally {
                delete img.dataset.mediaLoading;
                release?.();
            }
        }

        pumpImageQueue() {
            // Reserve one of four cover slots for the open detail or edit panel.
            while (this.activeImageLoads < 4 && this.imageQueue.length) {
                const priorityIndex = this.activePriorityImageLoads < 1
                    ? this.imageQueue.findIndex(job => job.priority) : -1;
                const backgroundIndex = this.activeImageLoads - this.activePriorityImageLoads < 3
                    ? this.imageQueue.findIndex(job => !job.priority) : -1;
                const index = priorityIndex >= 0 ? priorityIndex : backgroundIndex;
                if (index < 0) break;
                const [job] = this.imageQueue.splice(index, 1);
                if (job.epoch !== this.generation || this.state !== 'ready' ||
                    !job.img.isConnected || job.img.getAttribute('data-catalog-media') !== job.key) {
                    job.resolve(null);
                    continue;
                }
                this.activeImageLoads++;
                if (job.priority) this.activePriorityImageLoads++;
                job.resolve(() => {
                    this.activeImageLoads--;
                    if (job.priority) this.activePriorityImageLoads--;
                    this.pumpImageQueue();
                });
            }
        }

        observeImages(container) {
            const observed = new Set();
            const viewport = typeof IntersectionObserver === 'function'
                ? new IntersectionObserver(entries => {
                    for (const entry of entries) {
                        if (!entry.isIntersecting) continue;
                        viewport.unobserve(entry.target);
                        observed.delete(entry.target);
                        this.loadImage(entry.target);
                    }
                }, { rootMargin: '300px 0px' }) : null;
            const scan = () => {
                for (const [img, url] of this.objectURLs) if (!img.isConnected) {
                    URL.revokeObjectURL(url);
                    this.objectURLs.delete(img);
                }
                for (const img of observed) if (!img.isConnected) {
                    viewport.unobserve(img);
                    observed.delete(img);
                }
                container.querySelectorAll('img[data-catalog-media]').forEach(img => {
                    if (viewport && img.closest?.('#books-list')) {
                        if (!observed.has(img) && !img.dataset.mediaLoading &&
                            img.dataset.mediaLoaded !== img.getAttribute('data-catalog-media') &&
                            this.failedImages.get(img) !== img.getAttribute('data-catalog-media')) {
                            observed.add(img);
                            viewport.observe(img);
                        }
                    } else {
                        this.loadImage(img, !img.closest?.('#books-list'));
                    }
                });
            };
            const observer = new MutationObserver(scan);
            observer.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-catalog-media'] });
            this.addEventListener('statechange', () => { if (this.state === 'ready') scan(); });
            scan();
            return observer;
        }
    }
    root.CatalogClient = CatalogClient;
    if (typeof module !== 'undefined') module.exports = { CatalogClient };
})(typeof window !== 'undefined' ? window : globalThis);
