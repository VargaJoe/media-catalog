/* Native credential lifecycle. Secrets only cross a protected native store and auth request. */
(function (root) {
    'use strict';

    function nativePlugin(config = root.MEDIA_CATALOG_CLIENT, cap = root.Capacitor, desktop = root.pywebview?.api) {
        if (config?.platform === 'windows' && config.native === true && desktop &&
            ['load_remembered_login', 'store_remembered_login', 'forget_remembered_login'].every(key => typeof desktop[key] === 'function')) {
            const invoke = async (method, ...args) => {
                try { return await desktop[method](...args); }
                catch (error) { throw { code: String(error?.message || '').match(/REMEMBER_[A-Z_]+/)?.[0] || 'REMEMBER_STORAGE_UNAVAILABLE' }; }
            };
            return {
                load: ({ server }) => invoke('load_remembered_login', server),
                store: async ({ server, password }) => {
                    const result = await invoke('store_remembered_login', server, password);
                    return { saved: result?.remembered === true };
                },
                forget: ({ server }) => invoke('forget_remembered_login', server)
            };
        }
        if (config?.platform !== 'android' || config?.native !== true || !cap) return null;
        const plugin = cap.Plugins?.RememberedLogin || cap.registerPlugin?.('RememberedLogin');
        if (['load', 'store', 'forget'].every(method => typeof plugin?.[method] === 'function')) return plugin;
        if (typeof cap.nativePromise === 'function') return Object.fromEntries(
            ['load', 'store', 'forget'].map(method => [method, options => cap.nativePromise('RememberedLogin', method, options)]));
        return null;
    }

    function nativeError(error) {
        const messages = {
            REMEMBER_INVALID_SERVER: 'A szerver címe nem érvényes. Ellenőrizd a szerverbeállítást.',
            REMEMBER_INVALID_PASSWORD: 'A megjegyzéshez adj meg érvényes jelszót.',
            REMEMBER_STORED_LOGIN_INVALID: 'A megjegyzett jelszó sérült vagy már nem olvasható. Töröld, majd add meg újra.',
            REMEMBER_STORAGE_UNAVAILABLE: 'Az eszköz védett jelszótárolója nem érhető el. Próbáld újra.',
            REMEMBER_INTERRUPTED: 'A jelszótároló művelete megszakadt. Próbáld újra.'
        };
        return messages[error?.code] || 'Az eszköz védett jelszótárolója nem érhető el. Próbáld újra.';
    }

    class RememberedLoginController {
        constructor(client, options = {}) {
            this.client = client;
            this.plugin = options.plugin || null;
            this.timeout = options.timeout || 8000;
            this.onChange = options.onChange || (() => {});
            this.revision = 0;
            this.blocked = options.blocked === true;
            this.remembered = false;
            this.pending = false;
            this.issue = '';
            // Keep the actual native operation in this chain even if its caller
            // times out. A later forget must never race ahead of a pending store.
            this.mutations = Promise.resolve();
        }

        changed() { this.onChange(this); }
        current(ticket, generation) {
            return ticket.revision === this.revision && ticket.server === this.client.base &&
                (generation === undefined || generation === this.client.generation);
        }
        deadline(operation) {
            let timer;
            return Promise.race([operation, new Promise((_, reject) => {
                timer = setTimeout(() => reject(Object.assign(new Error('Native credentials unavailable'),
                    { code: 'CREDENTIALS_UNAVAILABLE' })), this.timeout);
            })]).finally(() => clearTimeout(timer));
        }
        mutate(method, options, ticket) {
            const operation = this.mutations.catch(() => {}).then(() => {
                if (ticket && !this.current(ticket)) return { cancelled: true };
                if (!this.plugin) throw Object.assign(new Error('Native credentials unavailable'), { code: 'CREDENTIALS_UNAVAILABLE' });
                return this.plugin[method](options);
            });
            this.mutations = operation;
            return this.deadline(operation);
        }
        cancel(message = 'Add meg a jelszót a másik belépéshez.') {
            this.revision++;
            this.blocked = true;
            this.pending = false;
            this.issue = '';
            const info = this.client.info;
            this.client.clear();
            this.client.info = info;
            this.client.setState(info?.auth_required ? 'authentication' : 'disconnected', message);
            this.changed();
        }
        async check(secret, ticket) {
            const operation = this.client.connect(secret);
            const generation = this.client.generation;
            const success = await operation;
            return { success: this.current(ticket, generation) && success, current: this.current(ticket, generation), generation };
        }
        async connect(password = '', remember = false, options = {}) {
            const ticket = { revision: ++this.revision, server: this.client.base };
            this.pending = true;
            this.issue = '';
            this.changed();
            try {
                let outcome = await this.check(password, ticket);
                if (!outcome.current) return false;
                if (password) {
                    if (outcome.success) {
                        this.blocked = false;
                        if (remember && !this.client.passwordAuthenticated) {
                            this.blocked = true;
                            this.issue = 'A szerver nem igazolta a jelszavas belépést, ezért a jelszót nem jegyeztük meg.';
                        } else if (remember) {
                            try {
                                const saved = await this.mutate('store', { server: ticket.server, password }, ticket);
                                if (!this.current(ticket, outcome.generation)) return false;
                                if (saved?.saved !== true) throw new Error('Credential save was not confirmed');
                                this.remembered = true;
                            } catch (error) {
                                if (this.current(ticket, outcome.generation)) {
                                    this.blocked = true;
                                    this.remembered = false;
                                    this.issue = 'Sikeres belépés, de a jelszó megjegyzése nem sikerült. ' + nativeError(error);
                                    // A late store response cannot enable automatic login
                                    // after a timeout; cleanup follows the real native call.
                                    this.mutate('forget', { server: ticket.server }).catch(() => {});
                                }
                            }
                        }
                    }
                    return outcome.success;
                }
                if (outcome.success || this.blocked || options.allowSaved === false || !this.plugin ||
                    this.client.state !== 'authentication' || !this.client.info?.auth_required ||
                    this.client.info?.product !== 'media-catalog' || this.client.info?.api_version !== 1 ||
                    !this.client.info?.remote_enabled) return outcome.success;
                let loaded;
                try { loaded = await this.deadline(Promise.resolve().then(() => this.plugin.load({ server: ticket.server }))); }
                catch (error) {
                    if (this.current(ticket, outcome.generation)) {
                        this.issue = nativeError(error) + ' Add meg kézzel, vagy töröld a megjegyzett jelszót.';
                    }
                    return false;
                }
                if (!this.current(ticket, outcome.generation)) return false;
                this.remembered = loaded?.remembered === true;
                if (!this.remembered || typeof loaded.password !== 'string' || !loaded.password) return false;
                // Never fill a DOM field or keep the credential on the controller.
                outcome = await this.check(loaded.password, ticket);
                loaded.password = null;
                if (!outcome.current) return false;
                if (!outcome.success && this.client.loginStatus === 401) {
                    this.blocked = true;
                    try {
                        const forgotten = await this.mutate('forget', { server: ticket.server });
                        if (!this.current(ticket, outcome.generation)) return false;
                        if (forgotten?.forgotten !== true) throw new Error('Credential deletion was not confirmed');
                        this.remembered = false;
                        this.issue = 'A megjegyzett jelszó már nem érvényes, ezért töröltük. Add meg az aktuális jelszót.';
                    } catch (_) {
                        if (this.current(ticket, outcome.generation)) this.issue = 'A megjegyzett jelszó már nem érvényes, de a törlése nem sikerült. Töröld a megjegyzett jelszót, majd add meg az aktuálisat.';
                    }
                }
                return outcome.success;
            } finally {
                password = '';
                if (this.current(ticket)) { this.pending = false; this.changed(); }
            }
        }
        async forget() {
            const ticket = { revision: ++this.revision, server: this.client.base };
            this.blocked = true;
            this.pending = true;
            this.issue = '';
            this.changed();
            try {
                const result = await this.mutate('forget', { server: ticket.server });
                if (!this.current(ticket)) return false;
                if (result?.forgotten !== true) throw new Error('Credential deletion was not confirmed');
                this.remembered = false;
                return true;
            } catch (_) {
                if (this.current(ticket)) this.issue = 'A megjegyzett jelszó törlése nem sikerült. Próbáld újra; az automatikus belépés le van állítva.';
                return false;
            } finally {
                if (this.current(ticket)) { this.pending = false; this.changed(); }
            }
        }
    }
    root.RememberedLogin = { nativePlugin, nativeError, RememberedLoginController };
    if (typeof module !== 'undefined' && module.exports) module.exports = root.RememberedLogin;
})(typeof window !== 'undefined' ? window : globalThis);
