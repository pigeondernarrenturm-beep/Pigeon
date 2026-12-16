(() => {
    "use strict";

    const TOKEN_KEY = "pigeon-paired-session";
    const PAIR_MESSAGE = "U Pigeonu na PC-u otvori kod za povezivanje i skeniraj ga kamerom telefona.";
    const tokenPattern = /^[A-Za-z0-9_-]{24,128}$/;
    const token = readPairingToken();
    let phone = null;
    let microscope = null;

    function readPairingToken() {
        // GitHub Pages is for standalone photography. A pairing token belongs to the PC's origin.
        if (location.protocol !== "https:" || /(?:^|\.)github\.io$/i.test(location.hostname)) {
            return "";
        }
        const fromLink = new URLSearchParams(location.hash.slice(1)).get("pair");
        if (fromLink && tokenPattern.test(fromLink)) {
            try {
                sessionStorage.setItem(TOKEN_KEY, fromLink);
                history.replaceState(null, "", location.pathname + location.search);
            } catch (_) {
                // Pairing still works for this page if storage is unavailable.
            }
            return fromLink;
        }
        try {
            const saved = sessionStorage.getItem(TOKEN_KEY) || "";
            return tokenPattern.test(saved) ? saved : "";
        } catch (_) {
            return "";
        }
    }

    async function request(session, path, options = {}) {
        const controller = new AbortController();
        session.controller = controller;
        const timeout = setTimeout(() => controller.abort(), 4000);
        try {
            const response = await fetch(path, {
                ...options,
                headers: { Authorization: `Bearer ${token}`, ...options.headers },
                mode: "same-origin",
                credentials: "omit",
                cache: "no-store",
                redirect: "error",
                signal: controller.signal,
            });
            if (response.status === 401 || response.status === 403) {
                throw new Error("pairing");
            }
            if (!response.ok && response.status !== 409) {
                throw new Error("network");
            }
            if (path === "/api/status" && response.ok) {
                return await response.json();
            }
            if (path === "/api/microscope" && response.status === 200) {
                return await response.blob();
            }
            return response.status;
        } finally {
            clearTimeout(timeout);
            session.controller = null;
        }
    }

    function stopPhone() {
        if (!phone) return;
        const session = phone;
        phone = null;
        clearTimeout(session.timer);
        if (session.controller) session.controller.abort();
        session.status.remove();
    }

    function startPhone(video) {
        stopPhone();
        if (!token || !video) return;
        const status = document.createElement("div");
        status.setAttribute("role", "status");
        Object.assign(status.style, {
            position: "absolute", top: "58px", right: "12px", zIndex: "5",
            maxWidth: "80%", padding: "6px 10px", borderRadius: "6px",
            background: "#111827", color: "#fff", font: "14px system-ui",
        });
        status.textContent = "Provjeravam vezu s PC-jem…";
        const container = document.getElementById("cameraModal") || video.parentElement;
        container.append(status);
        const canvas = document.createElement("canvas");
        const session = { status, canvas, send: false, timer: null, controller: null };
        phone = session;

        async function sendFrame() {
            if (phone !== session) return;
            let interval = 140;
            try {
                if (!session.send) {
                    const modes = await request(session, "/api/status");
                    if (phone !== session) return;
                    session.send = modes.phoneEnabled === true;
                    if (!session.send) {
                        status.textContent = "Na PC-u uključi MOBILNA KAMERA.";
                        interval = 850;
                    }
                }
                if (session.send && video.videoWidth && video.videoHeight && !video.paused) {
                    const scale = Math.min(1, 960 / video.videoWidth, 720 / video.videoHeight);
                    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
                    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
                    canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
                    const jpeg = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.7));
                    if (phone !== session) return;
                    if (!jpeg) throw new Error("frame");
                    const result = await request(session, "/api/phone-frame", {
                        method: "POST", headers: { "Content-Type": "image/jpeg" }, body: jpeg,
                    });
                    if (phone !== session) return;
                    session.send = result !== 409;
                    status.textContent = session.send ? "Slika uživo ide na PC." : "Na PC-u uključi MOBILNA KAMERA.";
                    if (!session.send) interval = 850;
                }
            } catch (error) {
                if (phone !== session) return;
                if (error.message === "pairing") {
                    status.textContent = PAIR_MESSAGE;
                    return;
                }
                status.textContent = "Čekam vezu s PC-jem…";
                session.send = false;
                interval = 900;
            }
            if (phone === session) session.timer = setTimeout(sendFrame, interval);
        }

        void sendFrame();
    }

    function closeMicroscope() {
        if (!microscope) return;
        const session = microscope;
        microscope = null;
        clearTimeout(session.timer);
        if (session.controller) session.controller.abort();
        if (session.imageUrl) URL.revokeObjectURL(session.imageUrl);
        session.panel.remove();
        if (session.trigger instanceof HTMLElement && session.trigger.isConnected) {
            session.trigger.focus();
        }
    }

    function openMicroscope() {
        if (microscope) return;
        if (!token) {
            window.alert(PAIR_MESSAGE);
            return;
        }
        stopPhone();
        const trigger = document.activeElement;
        const panel = document.createElement("section");
        panel.setAttribute("role", "dialog");
        panel.setAttribute("aria-modal", "true");
        panel.setAttribute("aria-label", "Mikroskop uživo");
        Object.assign(panel.style, {
            position: "fixed", inset: "0", zIndex: "10000", background: "#080c12", color: "#fff",
            display: "grid", gridTemplateRows: "auto minmax(0, 1fr) auto",
            padding: "max(12px, env(safe-area-inset-top)) 12px max(12px, env(safe-area-inset-bottom))",
            font: "16px system-ui",
        });
        const heading = document.createElement("div");
        Object.assign(heading.style, { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px" });
        const title = document.createElement("strong");
        title.textContent = "MIKROSKOP UŽIVO";
        const close = document.createElement("button");
        close.type = "button";
        close.textContent = "ZATVORI";
        close.style.padding = "10px";
        close.onclick = closeMicroscope;
        heading.append(title, close);

        const image = document.createElement("img");
        image.alt = "Slika sa mikroskopske kamere";
        Object.assign(image.style, { width: "100%", height: "100%", objectFit: "contain", minHeight: "0" });
        image.style.visibility = "hidden";
        const status = document.createElement("p");
        status.setAttribute("role", "status");
        status.textContent = "Čekam mikroskopsku kameru s PC-ja…";
        panel.append(heading, image, status);
        document.body.append(panel);
        close.focus();

        const session = { trigger, panel, imageUrl: null, controller: null, timer: null };
        microscope = session;
        function clearImage() {
            if (session.imageUrl) URL.revokeObjectURL(session.imageUrl);
            session.imageUrl = null;
            image.removeAttribute("src");
            image.style.visibility = "hidden";
        }

        async function readFrame() {
            if (microscope !== session) return;
            let interval = 140;
            try {
                const jpeg = await request(session, "/api/microscope");
                if (microscope !== session) return;
                if (jpeg instanceof Blob) {
                    const last = session.imageUrl;
                    session.imageUrl = URL.createObjectURL(jpeg);
                    image.src = session.imageUrl;
                    image.style.visibility = "visible";
                    if (last) URL.revokeObjectURL(last);
                    status.textContent = "Uživo s PC-ja.";
                } else {
                    clearImage();
                    status.textContent = "Na PC-u pokreni UŽIVO s mikroskopske kamere.";
                    interval = 850;
                }
            } catch (error) {
                if (microscope !== session) return;
                clearImage();
                if (error.message === "pairing") {
                    status.textContent = PAIR_MESSAGE;
                    return;
                }
                status.textContent = "Čekam vezu s PC-jem…";
                interval = 900;
            }
            if (microscope === session) session.timer = setTimeout(readFrame, interval);
        }
        void readFrame();
    }

    window.addEventListener("pagehide", () => {
        stopPhone();
        closeMicroscope();
    });
    document.addEventListener("keydown", event => {
        if (event.key === "Escape" && microscope) closeMicroscope();
    });
    window.PigeonLive = { startPhone, stopPhone, openMicroscope };
})();
