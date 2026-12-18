(() => {
    "use strict";

    const PAIR_MESSAGE = "Pri prvom povezivanju skeniraj QR kod sa PC-ja.";
    const STORAGE_KEY = "pigeonLivePairingKeyV1";
    const SESSION_STORAGE_KEY = "pigeonLiveLastSessionV1";
    const OFFER_ERROR = "Čekam Pigeon na PC-ju…";
    const ANSWER_ERROR = "Ponovo uspostavljam vezu…";
    const CONNECTION_ERROR = "Ponovo uspostavljam vezu…";
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let secret = null;
    let automatic = false;
    let retryTimer = 0;
    let lastError = "";
    let lastSessionRoom = "";
    try { lastSessionRoom = sessionStorage.getItem(SESSION_STORAGE_KEY) || ""; } catch {}
    let pairingExpires = 0;
    let link = null;
    let phone = null;
    let microscope = null;

    function usePairingCode() {
        const parameters = new URLSearchParams(location.hash.slice(1));
        let code = parameters.get("live");
        if (!code && !secret) {
            try { code = localStorage.getItem(STORAGE_KEY); } catch {}
            if (/^[A-Za-z0-9_-]{43}$/.test(code || "")) {
                secret = decode(code);
                automatic = true;
                if (phone || microscope) startRequestedLink();
            }
            return;
        }
        if (!/^[A-Za-z0-9_-]{43}$/.test(code || "")) return;
        secret = decode(code);
        automatic = parameters.get("auto") === "1";
        lastError = "";
        pairingExpires = Date.now() + 300000;
        try {
            history.replaceState(null, "", location.pathname + location.search);
        } catch {
            // The QR can still be used if the browser blocks history changes.
        }
        clearTimeout(retryTimer);
        if (link) endLink(link);
        if (phone || microscope) startRequestedLink();
    }

    function startRequestedLink() {
        clearTimeout(retryTimer);
        if (secret && !link && (phone || microscope)) void connect(secret, automatic);
        else updateViews();
    }

    function encode(bytes) {
        let binary = "";
        for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
        return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    }

    function decode(value) {
        const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
        return Uint8Array.from(binary, character => character.charCodeAt(0));
    }

    function signalAad(kind) {
        return encoder.encode("Pigeon/live/v1/" + kind);
    }

    async function requestSignal(session, kind, payload) {
        const url = new URL(APPS_SCRIPT_URL);
        const parameters = { live: payload ? "put" : "get", room: session.room, kind };
        const options = { credentials: "omit", cache: "no-store" };
        if (payload) {
            options.method = "POST";
            options.headers = { "Content-Type": "text/plain;charset=UTF-8" };
            options.body = JSON.stringify({ ...parameters, payload });
        } else {
            url.search = new URLSearchParams(parameters);
        }
        const controller = new AbortController();
        session.request = controller;
        const timeout = setTimeout(() => controller.abort(), 9000);
        try {
            const response = await fetch(url, { ...options, signal: controller.signal });
            if (!response.ok) throw new Error("Signaling unavailable");
            return await response.json();
        } finally {
            clearTimeout(timeout);
            session.request = null;
        }
    }

    async function readOffer(session) {
        const deadline = Date.now() + 45000;
        while (link === session && Date.now() < deadline) {
            let reply;
            try {
                reply = await requestSignal(session, "offer");
            } catch {
                // The QR opens immediately, even while the PC's offer is being published.
            }
            if (typeof reply?.payload === "string" && reply.payload.length <= 30000) {
                const bytes = decode(reply.payload);
                const plaintext = await crypto.subtle.decrypt(
                    { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: signalAad("offer") },
                    session.key, bytes.slice(12),
                );
                const offer = JSON.parse(decoder.decode(plaintext));
                if (offer.type !== "offer" || typeof offer.sdp !== "string") throw new Error("Invalid offer");
                return offer;
            }
            await new Promise(resolve => setTimeout(resolve, 750));
        }
        throw new Error("Pairing expired");
    }

    async function findSession(session, pairingKey) {
        session.room = encode(await crypto.subtle.digest("SHA-256", pairingKey));
        session.key = await crypto.subtle.importKey("raw", pairingKey, "AES-GCM", false, ["encrypt", "decrypt"]);
        const deadline = Date.now() + 45000;
        while (link === session && Date.now() < deadline) {
            try {
                const reply = await requestSignal(session, "offer");
                if (typeof reply?.payload === "string" && reply.payload.length <= 2048) {
                    const bytes = decode(reply.payload);
                    const value = await crypto.subtle.decrypt(
                        { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: signalAad("offer") },
                        session.key, bytes.slice(12),
                    );
                    const announcement = JSON.parse(JSON.parse(decoder.decode(value)).sdp);
                    if (announcement.expires > Date.now() && /^[A-Za-z0-9_-]{43}$/.test(announcement.secret)) {
                        const sessionSecret = decode(announcement.secret);
                        const room = encode(await crypto.subtle.digest("SHA-256", sessionSecret));
                        if (room !== lastSessionRoom) return sessionSecret;
                    }
                }
            } catch {
                // The computer may be starting or between connections.
            }
            await new Promise(resolve => setTimeout(resolve, 2000));
        }
        throw new Error("Computer unavailable");
    }

    function waitForIce(peer) {
        if (peer.iceGatheringState === "complete") return Promise.resolve();
        return new Promise(resolve => {
            // Some browsers keep gathering even while a usable answer is available.
            const timeout = setTimeout(finish, 7000);
            function finish() {
                clearTimeout(timeout);
                peer.removeEventListener("icegatheringstatechange", check);
                resolve();
            }
            function check() {
                if (peer.iceGatheringState === "complete") finish();
            }
            peer.addEventListener("icegatheringstatechange", check);
            check();
        });
    }

    async function sendAnswer(session, description) {
        const nonce = crypto.getRandomValues(new Uint8Array(12));
        const value = encoder.encode(JSON.stringify({ type: description.type, sdp: description.sdp }));
        const ciphertext = await crypto.subtle.encrypt(
            { name: "AES-GCM", iv: nonce, additionalData: signalAad("answer") }, session.key, value,
        );
        const bytes = new Uint8Array(nonce.length + ciphertext.byteLength);
        bytes.set(nonce);
        bytes.set(new Uint8Array(ciphertext), nonce.length);
        const result = await requestSignal(session, "answer", encode(bytes));
        if (result.success !== true) throw new Error("Answer rejected");
    }

    function endLink(session, error = "") {
        if (link !== session) return;
        clearTimeout(session.connectionTimeout);
        if (session.request) session.request.abort();
        const peer = session.peer;
        link = null;
        lastError = error;
        if (peer) peer.close();
        updateViews();
        if (error && automatic && (phone || microscope)) {
            clearTimeout(retryTimer);
            retryTimer = setTimeout(startRequestedLink, 2000);
        }
    }

    async function connect(pairingKey, useDiscovery) {
        const session = { ready: false, phoneEnabled: false, microscopeAvailable: false };
        link = session;
        updateViews();
        let failure = OFFER_ERROR;
        try {
            const secret = useDiscovery ? await findSession(session, pairingKey) : pairingKey;
            if (link !== session) return;
            session.room = encode(await crypto.subtle.digest("SHA-256", secret));
            session.key = await crypto.subtle.importKey("raw", secret, "AES-GCM", false, ["encrypt", "decrypt"]);
            const offer = await readOffer(session);
            if (link !== session) return;

            failure = ANSWER_ERROR;
            const peer = new RTCPeerConnection({ iceServers: [] });
            session.peer = peer;
            peer.ontrack = event => {
                if (event.track.kind === "video" && link === session) {
                    session.remote = new MediaStream([event.track]);
                    updateViews();
                }
            };
            peer.ondatachannel = event => {
                const channel = event.channel;
                if (channel.label !== "pigeon") {
                    channel.close();
                    return;
                }
                session.channel = channel;
                channel.onopen = () => sendMobileStatus(session);
                channel.onclose = () => endLink(session, CONNECTION_ERROR);
                channel.onmessage = message => {
                    if (link !== session || typeof message.data !== "string") return;
                    let status;
                    try { status = JSON.parse(message.data); } catch { return; }
                    if (typeof status?.phoneEnabled !== "boolean" || typeof status.microscopeAvailable !== "boolean") return;
                    clearTimeout(session.connectionTimeout);
                    if (!session.ready && useDiscovery) {
                        try { localStorage.setItem(STORAGE_KEY, encode(pairingKey)); } catch {}
                        pairingExpires = 0;
                    }
                    session.ready = true;
                    lastError = "";
                    session.phoneEnabled = status.phoneEnabled;
                    session.microscopeAvailable = status.microscopeAvailable;
                    sendMobileStatus(session);
                    updateViews();
                };
            };
            peer.onconnectionstatechange = () => {
                if (peer.connectionState === "failed") endLink(session, CONNECTION_ERROR);
            };
            await peer.setRemoteDescription(offer);
            const video = peer.getTransceivers().find(transceiver => transceiver.receiver.track.kind === "video");
            if (!video) throw new Error("Missing video transceiver");
            video.direction = "sendrecv";
            session.sender = video.sender;
            await peer.setLocalDescription(await peer.createAnswer());
            await waitForIce(peer);
            if (link !== session) return;
            await sendAnswer(session, peer.localDescription);
            if (useDiscovery) {
                lastSessionRoom = session.room;
                try { sessionStorage.setItem(SESSION_STORAGE_KEY, lastSessionRoom); } catch {}
            }
            if (link === session && !session.ready) {
                session.connectionTimeout = setTimeout(() => endLink(session, CONNECTION_ERROR), 30000);
            }
        } catch {
            if (!session.ready) endLink(session, failure);
        }
    }

    function sendMobileStatus(session = link) {
        if (session?.channel?.readyState !== "open") return;
        const status = JSON.stringify({ phoneRequested: Boolean(phone), microscopeRequested: Boolean(microscope) });
        if (session.mobileStatus === status) return;
        try {
            session.channel.send(status);
            session.mobileStatus = status;
        } catch {}
    }

    function releaseIdleLink() {
        sendMobileStatus();
        clearTimeout(retryTimer);
        if (phone || microscope) return;
        if (!link) {
            restorePersistentPairing();
            return;
        }
        const session = link;
        setTimeout(() => {
            if (!phone && !microscope) {
                if (link === session) endLink(session);
                restorePersistentPairing();
            }
        }, 200);
    }

    function restorePersistentPairing() {
        if (automatic) return;
        secret = null;
        pairingExpires = 0;
        lastError = "";
        usePairingCode();
    }

    function updateViews() {
        const track = link?.ready && link.phoneEnabled ? phone?.video.srcObject?.getVideoTracks()[0] : null;
        if (link?.sender && link.track !== (track || null)) {
            const session = link;
            session.track = track || null;
            session.sender.replaceTrack(session.track).catch(() => endLink(session, CONNECTION_ERROR));
        }
        if (phone) {
            phone.status.textContent = !secret ? PAIR_MESSAGE : lastError ||
                (track ? "" : "Povezujem se s PC-jem…");
            phone.status.hidden = !phone.status.textContent;
        }
        if (microscope) {
            const stream = link?.ready && link.microscopeAvailable ? link.remote : null;
            if (microscope.video.srcObject !== (stream || null)) {
                microscope.video.srcObject = stream || null;
                if (stream) void microscope.video.play().catch(() => {});
            }
            microscope.video.style.visibility = stream ? "visible" : "hidden";
            microscope.status.textContent = !secret ? PAIR_MESSAGE : lastError ||
                (stream ? "" : link?.ready ? "Na PC-ju pokreni UŽIVO HY5100." : "Povezujem se s PC-jem…");
        }
    }

    function stopPhone() {
        if (!phone) return;
        phone.status.remove();
        phone = null;
        updateViews();
        releaseIdleLink();
    }

    function startPhone(video) {
        stopPhone();
        if (!video) return;
        const status = document.createElement("div");
        status.setAttribute("role", "status");
        Object.assign(status.style, {
            position: "absolute", top: "58px", right: "12px", zIndex: "5", maxWidth: "80%",
            padding: "6px 10px", borderRadius: "6px", background: "#111827", color: "#fff",
            font: "14px system-ui",
        });
        (document.getElementById("cameraModal") || video.parentElement).append(status);
        phone = { video, status };
        sendMobileStatus();
        startRequestedLink();
    }

    function closeMicroscope() {
        if (!microscope) return;
        const { trigger, panel, video } = microscope;
        microscope = null;
        video.srcObject = null;
        panel.remove();
        if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
        releaseIdleLink();
    }

    function openMicroscope() {
        if (microscope) return;
        stopPhone();
        const trigger = document.activeElement;
        const panel = document.createElement("section");
        panel.className = "microscope-preview landscape-screen";
        panel.setAttribute("role", "dialog");
        panel.setAttribute("aria-modal", "true");
        panel.setAttribute("aria-label", "Mikroskop uživo");
        const heading = document.createElement("div");
        heading.className = "camera-header";
        const title = document.createElement("strong");
        title.className = "camera-info";
        title.textContent = "MIKROSKOP UŽIVO";
        const close = document.createElement("button");
        close.type = "button";
        close.className = "close-camera";
        close.textContent = "ZATVORI";
        close.onclick = closeMicroscope;
        heading.append(title, close);

        const video = document.createElement("video");
        video.setAttribute("aria-label", "Slika sa mikroskopske kamere");
        video.autoplay = video.muted = video.playsInline = true;
        video.onclick = () => { void video.play().catch(() => {}); };
        const status = document.createElement("p");
        status.className = "camera-status";
        status.setAttribute("role", "status");
        panel.append(video, heading, status);
        document.body.append(panel);
        microscope = { trigger, panel, video, status };
        sendMobileStatus();
        close.focus();
        startRequestedLink();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", usePairingCode, { once: true });
    } else {
        usePairingCode();
    }
    window.addEventListener("hashchange", usePairingCode);
    window.addEventListener("pagehide", () => {
        stopPhone();
        closeMicroscope();
        if (link) endLink(link);
    });
    document.addEventListener("keydown", event => {
        if (event.key === "Escape") closeMicroscope();
    });
    function isBusy() {
        return Boolean(phone || microscope || link || (secret && Date.now() < pairingExpires));
    }

    window.PigeonLive = { startPhone, stopPhone, openMicroscope, isBusy };
})();
