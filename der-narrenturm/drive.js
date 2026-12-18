/* Private Drive library and outgoing mail for Der Narrenturm. */
(function () {
    "use strict";

    const DRIVE_API = "https://www.googleapis.com/drive/v3/";
    const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
    const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
    const MAIL_SCOPE = "https://www.googleapis.com/auth/gmail.send";
    const EMAIL_SCOPE = "https://www.googleapis.com/auth/userinfo.email";
    const USERINFO_API = "https://openidconnect.googleapis.com/v1/userinfo";
    const RECIPIENT = "pigeon.der.narrenturm@gmail.com";
    const SHELVES = [
        "RAZNO", "NEUROHIRURGIJA", "ORL I MFH", "CITOLOGIJA", "HEMATOPATOLOGIJA",
        "GRUDNA I HIRURGIJA DOJKE", "KARDIOVASKULARNA HIRURGIJA", "ABDOMINALNA HIRURGIJA",
        "UROLOGIJA", "GINEKOLOGIJA", "PLASTIČNA I ENDOKRINA HIRURGIJA", "ORTOPEDIJA"
    ];
    const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".PNG", ".JPG", ".JPEG"];
    const FOLDER_TYPE = "application/vnd.google-apps.folder";
    const ID_PATTERN = /^[A-Za-z0-9_-]+$/;
    const tokens = new Map();
    let authorizedImages = new Set();
    let authorization = null;
    let sending = false;

    // The official client script provides the OAuth popup. The client ID and
    // folder ID locate our application/library, but do not grant access to it.
    if (!window.google?.accounts?.oauth2 && !document.querySelector('script[src="https://accounts.google.com/gsi/client"]')) {
        const script = document.createElement("script");
        script.src = "https://accounts.google.com/gsi/client";
        script.async = true;
        document.head.appendChild(script);
    }

    function configuration() {
        const config = window.NARRENTURM_CONFIG || {};
        if (!/^[A-Za-z0-9_.-]+\.apps\.googleusercontent\.com$/.test(config.clientId || "") ||
                !ID_PATTERN.test(config.folderId || "")) {
            throw new Error("Google Drive za Der Narrenturm još nije podešen.");
        }
        return config;
    }

    function currentToken(scope) {
        const saved = tokens.get(scope);
        if (!saved || Date.now() >= saved.expiresAt - 30000) {
            tokens.delete(scope);
            return null;
        }
        return saved.value;
    }

    function requestToken(scope) {
        const saved = currentToken(scope);
        if (saved) return Promise.resolve(saved);
        if (authorization) {
            return authorization.scope === scope ? authorization.promise :
                Promise.reject(new Error("Završi otvorenu Google prijavu pa pokušaj ponovo."));
        }
        const config = configuration();
        const oauth = window.google?.accounts?.oauth2;
        if (!oauth) return Promise.reject(new Error("Google prijava se još učitava. Pokušaj ponovo."));

        let resolveLogin, rejectLogin;
        const promise = new Promise((resolve, reject) => {
            resolveLogin = resolve;
            rejectLogin = reject;
        });
        const attempt = { scope, promise };
        authorization = attempt;
        const timeout = setTimeout(() => finish(new Error("Google prijava je istekla. Pokušaj ponovo.")), 240000);
        function finish(error, response) {
            if (authorization !== attempt) return;
            authorization = null;
            clearTimeout(timeout);
            if (error) {
                rejectLogin(error);
                return;
            }
            tokens.set(scope, { value: response.access_token, expiresAt: Date.now() + Number(response.expires_in) * 1000 });
            resolveLogin(response.access_token);
        }

        try {
            const requestedScopes = scope === MAIL_SCOPE ? [scope, "openid", EMAIL_SCOPE] : [scope];
            const client = oauth.initTokenClient({
                client_id: config.clientId,
                scope: requestedScopes.join(" "),
                include_granted_scopes: false,
                login_hint: config.loginHint || RECIPIENT,
                callback(response) {
                    if (response?.error || !response?.access_token || !(Number(response.expires_in) > 30) ||
                            !oauth.hasGrantedAllScopes(response, ...requestedScopes)) {
                        finish(new Error("Google pristup nije odobren. Pokušaj ponovo."));
                    } else {
                        finish(null, response);
                    }
                },
                error_callback() {
                    finish(new Error("Google prijava je zatvorena ili blokirana. Pokušaj ponovo."));
                }
            });
            // Keep this request within the button's user activation, so a
            // standalone mobile browser permits the consent popup.
            client.requestAccessToken({ prompt: "" });
        } catch (_) {
            finish(new Error("Google prijava se ne može otvoriti. Pokušaj ponovo."));
        }
        return promise;
    }

    async function connect() {
        await requestToken(DRIVE_SCOPE);
    }

    function isConnected() {
        return !!currentToken(DRIVE_SCOPE);
    }

    async function authenticatedFetch(url, scope, options = {}) {
        const token = currentToken(scope);
        if (!token) throw new Error("Google pristup je istekao. Poveži se ponovo.");
        let response;
        try {
            response = await fetch(url, {
                ...options,
                headers: { ...options.headers, Authorization: `Bearer ${token}` },
                credentials: "omit",
                cache: "no-store",
                redirect: "error",
                referrerPolicy: "no-referrer"
            });
        } catch (error) {
            if (error.name === "AbortError") throw error;
            throw new Error("Veza s Google servisom nije dostupna. Pokušaj ponovo.");
        }
        if (response.ok) return response;
        if (response.status === 401) {
            if (currentToken(scope) === token) tokens.delete(scope);
            throw new Error("Google pristup je istekao. Poveži se ponovo.");
        }
        if (response.status === 403) {
            throw new Error(scope === MAIL_SCOPE ? "Google nije dozvolio slanje pošte." : "Google nije dozvolio pristup biblioteci modlica.");
        }
        if (response.status === 404) throw new Error("Traženi sadržaj nije pronađen na Google Drive-u.");
        if (response.status === 429) throw new Error("Google servis je privremeno preopterećen. Pokušaj kasnije.");
        throw new Error("Google servis nije izvršio zahtjev. Pokušaj ponovo.");
    }

    function driveUrl(path, params) {
        const url = new URL(path, DRIVE_API);
        if (params) url.search = new URLSearchParams(params).toString();
        return url;
    }

    async function listChildren(folderId) {
        if (!ID_PATTERN.test(folderId)) throw new Error("Neispravan ID Drive foldera.");
        const files = [];
        const seen = new Set();
        let pageToken = "";
        do {
            const params = {
                q: `'${folderId}' in parents and trashed = false`,
                fields: "nextPageToken,incompleteSearch,files(id,name,mimeType)",
                pageSize: "1000"
            };
            if (pageToken) params.pageToken = pageToken;
            const response = await authenticatedFetch(driveUrl("files", params), DRIVE_SCOPE);
            const result = await response.json();
            if (result.incompleteSearch || !Array.isArray(result.files)) {
                throw new Error("Google Drive nije dovršio pretragu biblioteke.");
            }
            files.push(...result.files);
            pageToken = result.nextPageToken || "";
            if (pageToken && seen.has(pageToken)) throw new Error("Google Drive nije dovršio listanje biblioteke.");
            if (pageToken) seen.add(pageToken);
        } while (pageToken);
        return files;
    }

    function uniqueChild(children, name, folder = false) {
        const matches = children.filter(file => file.name === name &&
            (folder ? file.mimeType === FOLDER_TYPE : file.mimeType !== FOLDER_TYPE));
        if (matches.length !== 1 || !ID_PATTERN.test(matches[0].id || "")) {
            throw new Error(`U Drive biblioteci nedostaje ili je dupliran ${name}.`);
        }
        return matches[0];
    }

    async function metadata(children, name) {
        const { id } = uniqueChild(children, name);
        const response = await authenticatedFetch(driveUrl(`files/${id}`, { alt: "media" }), DRIVE_SCOPE);
        try {
            const data = await response.json();
            if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
            return data;
        } catch (_) {
            throw new Error(`Datoteka ${name} nije ispravna.`);
        }
    }

    function noteText(value) {
        if (typeof value !== "string") return "";
        // The desktop stores either plain text or serialized rich links.
        try {
            const parsed = JSON.parse(value);
            if (parsed && typeof parsed.text === "string") return parsed.text;
        } catch (_) { /* ordinary plaintext note */ }
        return value;
    }

    function microText(value) {
        if (typeof value === "string") return value;
        return typeof value?.text === "string" ? value.text : "";
    }

    function imageBasename(diagnosis) {
        // Same Unicode letters, digits, underscore, dash, whitespace and dot
        // treatment as the desktop filename convention.
        return diagnosis.replace(/[^\p{L}\p{N}\s_\-.]/gu, "_").replace(/\./g, "").trim();
    }

    function imageIndex(files) {
        const byName = new Map();
        for (const file of files) {
            if (file.mimeType === FOLDER_TYPE || !/\.(?:png|jpe?g)$/i.test(file.name || "") || !ID_PATTERN.test(file.id || "")) continue;
            const key = file.name.toLowerCase();
            if (!byName.has(key)) byName.set(key, []);
            byName.get(key).push(file);
        }
        return byName;
    }

    function diagnosisImages(index, shelf, diagnosis, notes) {
        const basename = imageBasename(diagnosis);
        if (!basename) return [];
        const images = [];
        for (let number = 1; number <= 99; number += 1) {
            const prefix = basename + (number === 1 ? "" : `(${number})`);
            let file;
            for (const extension of IMAGE_EXTENSIONS) {
                const candidates = index.get((prefix + extension).toLowerCase()) || [];
                if (candidates.length > 1) throw new Error("Biblioteka sadrži duplirane nazive slika. Provjeri folder shots.");
                if (candidates.length === 1) {
                    file = candidates[0];
                    break;
                }
            }
            if (!file) break;
            images.push({ id: file.id, name: file.name, note: noteText(notes[`${shelf}|${diagnosis}|${number - 1}`]) });
        }
        return images;
    }

    async function loadCatalog() {
        const root = await listChildren(configuration().folderId);
        const dataFolder = uniqueChild(root, "data", true);
        const shotsFolder = uniqueChild(root, "shots", true);
        const [dataFiles, shots] = await Promise.all([listChildren(dataFolder.id), listChildren(shotsFolder.id)]);
        const [diagnoses, microscopies, notes] = await Promise.all([
            metadata(dataFiles, "custom_diagnoses.json"),
            metadata(dataFiles, "mikroskopski_templates.json"),
            metadata(dataFiles, "template_napomene.json")
        ]);
        const index = imageIndex(shots);
        const shelfNames = [...SHELVES, ...Object.keys(diagnoses).filter(name => !SHELVES.includes(name))];
        const allowed = new Set();
        const shelves = shelfNames.map(name => {
            const records = Object.hasOwn(diagnoses, name) ? diagnoses[name] : [];
            if (!Array.isArray(records) || records.some(value => typeof value !== "string")) {
                throw new Error("Spisak dijagnoza na Google Drive-u nije ispravan.");
            }
            const items = [...new Set(records)].sort().map(title => {
                const images = diagnosisImages(index, name, title, notes);
                images.forEach(image => allowed.add(image.id));
                return { id: JSON.stringify([name, title]), title, microscopic: microText(microscopies[`${name}|${title}`]), images };
            });
            return { id: name, name, diagnoses: items };
        });
        authorizedImages = allowed;
        return { shelves };
    }

    async function loadImage(id, options = {}) {
        if (!authorizedImages.has(id)) throw new Error("Slika ne pripada trenutno učitanoj biblioteci.");
        const response = await authenticatedFetch(driveUrl(`files/${id}`, { alt: "media" }), DRIVE_SCOPE, { signal: options.signal });
        const blob = await response.blob();
        const header = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
        const jpeg = header[0] === 255 && header[1] === 216 && header[2] === 255;
        const png = header.length === 8 && header.every((byte, index) => byte === [137, 80, 78, 71, 13, 10, 26, 10][index]);
        if (!jpeg && !png) throw new Error("Drive datoteka nije JPEG ili PNG slika.");
        return blob.slice(0, blob.size, jpeg ? "image/jpeg" : "image/png");
    }

    function utf8Base64(text) {
        const bytes = new TextEncoder().encode(text);
        const parts = [];
        for (let i = 0; i < bytes.length; i += 8192) parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
        return btoa(parts.join(""));
    }

    function mimeSubject(title) {
        const chunks = [];
        let part = "";
        for (const char of title.replace(/[\r\n]+/g, " ")) {
            if (new TextEncoder().encode(part + char).length > 36) {
                chunks.push(part);
                part = "";
            }
            part += char;
        }
        if (part) chunks.push(part);
        return chunks.map(chunk => `=?UTF-8?B?${utf8Base64(chunk)}?=`).join("\r\n ");
    }

    async function sendModlica({ title, microscopic }) {
        if (sending) throw new Error("Slanje je već u toku.");
        if (typeof title !== "string" || !title.trim() || typeof microscopic !== "string" || !microscopic.trim()) {
            throw new Error("Ova dijagnoza nema modlicu za slanje.");
        }
        sending = true;
        try {
            await requestToken(MAIL_SCOPE);
            const identity = await (await authenticatedFetch(USERINFO_API, MAIL_SCOPE)).json();
            if (identity.email_verified !== true || !/^[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}$/.test(identity.email || "")) {
                throw new Error("Google nije potvrdio adresu pošiljaoca.");
            }
            const body = utf8Base64(microscopic).match(/.{1,76}/g).join("\r\n");
            const mime = [
                `From: ${identity.email}`, `To: ${RECIPIENT}`, `Subject: ${mimeSubject(title)}`,
                `Date: ${new Date().toUTCString().replace(/GMT$/, "+0000")}`, "MIME-Version: 1.0",
                "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", body, ""
            ].join("\r\n");
            const raw = utf8Base64(mime).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
            await authenticatedFetch(GMAIL_API, MAIL_SCOPE, {
                method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ raw })
            });
        } finally {
            sending = false;
        }
    }

    window.NarrenturmDrive = Object.freeze({ connect, isConnected, loadCatalog, loadImage, sendModlica });
}());
