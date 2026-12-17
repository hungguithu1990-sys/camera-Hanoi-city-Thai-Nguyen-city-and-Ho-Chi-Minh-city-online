(function () {
    "use strict";

    // =========================================================================
    // 1. MODULE QUẢN LÝ TOKEN TRÊN TRÌNH DUYỆT (sessionStorage)
    // =========================================================================
    const TokenManager = (function () {
        const STORAGE_KEY = "cam_client_auth_tokens_v1";
        const REFRESH_BUFFER_MS = 60 * 1000; // Tự làm mới trước khi hết hạn 60s

        function readStore() {
            try {
                const raw = sessionStorage.getItem(STORAGE_KEY);
                return raw ? JSON.parse(raw) : {};
            } catch (e) {
                return {};
            }
        }

        function writeStore(data) {
            try {
                sessionStorage.setItem(STORAGE_KEY, JSON.stringify(data));
            } catch (e) {
                console.warn("TokenManager: Không thể ghi vào sessionStorage.", e);
            }
        }

        return {
            /**
             * Lưu token xác thực cho một nguồn camera (providerKey)
             * @param {string} providerKey
             * @param {string} token
             * @param {number} ttlSeconds - Thời gian sống (giây), mặc định 3600s
             */
            setToken: function (providerKey, token, ttlSeconds) {
                const store = readStore();
                const ttl = typeof ttlSeconds === "number" ? ttlSeconds : 3600;
                store[providerKey] = {
                    token: token,
                    expiresAt: Date.now() + ttl * 1000,
                    updatedAt: Date.now()
                };
                writeStore(store);
            },

            /**
             * Lấy token còn hiệu lực; trả về null nếu hết hạn hoặc chưa có
             */
            getToken: function (providerKey) {
                const store = readStore();
                const entry = store[providerKey];
                if (!entry) return null;
                if (Date.now() >= entry.expiresAt - REFRESH_BUFFER_MS) {
                    return null;
                }
                return entry.token;
            },

            /**
             * Lấy token hoặc tự động gọi hàm refreshFn để làm mới token phía client
             * @param {string} providerKey
             * @param {Function} refreshFn - Trả về Promise<{ token, ttlSeconds }>
             */
            getOrRefreshToken: async function (providerKey, refreshFn) {
                const cached = this.getToken(providerKey);
                if (cached) return cached;

                if (typeof refreshFn === "function") {
                    const result = await refreshFn();
                    if (result && result.token) {
                        this.setToken(providerKey, result.token, result.ttlSeconds || 3600);
                        return result.token;
                    }
                }
                return null;
            },

            /**
             * Gắn token vào URL khi mở rộng thêm nguồn camera yêu cầu query token
             */
            appendTokenToUrl: function (url, providerKey, paramName) {
                const token = this.getToken(providerKey);
                if (!token || !url) return url;
                const sep = url.indexOf("?") === -1 ? "?" : "&";
                const key = paramName || "token";
                return url + sep + encodeURIComponent(key) + "=" + encodeURIComponent(token);
            },

            clearToken: function (providerKey) {
                const store = readStore();
                if (providerKey) {
                    delete store[providerKey];
                } else {
                    sessionStorage.removeItem(STORAGE_KEY);
                    return;
                }
                writeStore(store);
            }
        };
    })();

    // Xuất TokenManager ra global để dễ mở rộng module nguồn camera khác sau này
    window.TokenManager = TokenManager;

    // =========================================================================
    // 2. CẤU HÌNH & TRẠNG THÁI ỨNG DỤNG
    // =========================================================================
    const CONFIG = {
        csvUrl: "cameras.csv",
        cacheKey: "cameras_csv_cache_v2",
        pageSize: 12,
        refreshIntervalMs: 30000,
        refreshStaggerMs: 800,
        minValidWidth: 100
    };

    const state = {
        allCameras: new Array(),
        filteredCameras: new Array(),
        renderedCount: 0,
        activeHls: null,
        activeCardId: null,
        observer: null,
        refreshTimer: null,
        refreshQueueTimers: new Array()
    };

    const DOM = {
        grid: document.getElementById("cameraGrid"),
        searchInput: document.getElementById("searchInput"),
        statusFilter: document.getElementById("statusFilter"),
        loadMoreBtn: document.getElementById("loadMoreBtn"),
        reloadDataBtn: document.getElementById("reloadDataBtn"),
        statsText: document.getElementById("statsText"),
        emptyState: document.getElementById("emptyState"),
        activeStreamNotice: document.getElementById("activeStreamNotice")
    };

    // Ảnh placeholder SVG nhẹ khi chưa tải hoặc lỗi ảnh
    const PLACEHOLDER_SVG =
        "data:image/svg+xml;charset=utf-8," +
        encodeURIComponent(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">' +
                '<rect width="640" height="360" fill="#0d1117"/>' +
                '<text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" ' +
                'fill="#8b949e" font-family="sans-serif" font-size="20">Đang chờ ảnh tĩnh...</text>' +
            "</svg>"
        );

    // =========================================================================
    // 3. PHÂN TÁCH CSV THUẦN JAVASCRIPT (HỖ TRỢ DẤU NGOẶC KÉP & UTF-8)
    // =========================================================================
    function parseCSV(text) {
        const rows = new Array();
        let currentRow = new Array();
        let currentField = "";
        let inQuotes = false;

        // Loại bỏ BOM UTF-8 nếu có
        let cleanText = text;
        if (cleanText.charCodeAt(0) === 0xfeff) {
            cleanText = cleanText.slice(1);
        }

        for (let i = 0; i < cleanText.length; i++) {
            const ch = cleanText.charAt(i);
            const nextCh = i + 1 < cleanText.length ? cleanText.charAt(i + 1) : "";

            if (inQuotes) {
                if (ch === '"' && nextCh === '"') {
                    currentField += '"';
                    i++;
                } else if (ch === '"') {
                    inQuotes = false;
                } else {
                    currentField += ch;
                }
            } else {
                if (ch === '"') {
                    inQuotes = true;
                } else if (ch === ",") {
                    currentRow.push(currentField.trim());
                    currentField = "";
                } else if (ch === "\r" && nextCh === "\n") {
                    currentRow.push(currentField.trim());
                    rows.push(currentRow);
                    currentRow = new Array();
                    currentField = "";
                    i++;
                } else if (ch === "\n" || ch === "\r") {
                    currentRow.push(currentField.trim());
                    rows.push(currentRow);
                    currentRow = new Array();
                    currentField = "";
                } else {
                    currentField += ch;
                }
            }
        }

        if (currentField.length > 0 || currentRow.length > 0) {
            currentRow.push(currentField.trim());
            rows.push(currentRow);
        }

        return rows;
    }

    function normalizeHeader(name) {
        return String(name || "")
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/đ/g, "d")
            .replace(/[^a-z0-9]/g, "");
    }

    function mapRowsToCameras(rows) {
        if (!rows || rows.length < 2) return new Array();

        const rawHeaders = rows[0];
        const headerMap = {};
        for (let h = 0; h < rawHeaders.length; h++) {
            headerMap[normalizeHeader(rawHeaders[h])] = h;
        }

        function pick(row, candidates, fallback) {
            for (let c = 0; c < candidates.length; c++) {
                const idx = headerMap[candidates[c]];
                if (typeof idx === "number" && idx < row.length) {
                    const val = String(row[idx] || "").trim();
                    if (val !== "") {
                        return val;
                    }
                }
            }
            return fallback;
        }

        const list = new Array();
        for (let i = 1; i < rows.length; i++) {
            const r = rows[i];
            if (!r || r.length === 0) continue;
            if (r.length === 1 && r[0] === "") continue;

            // Ánh xạ đúng các cột chuẩn của cameras.csv TP.HCM:
            // - Tên hiển thị: ưu tiên "Vị trí", trống mới lấy "Tên camera"
            const name = pick(r, new Array("vitri", "tencamera", "ten", "name", "title", "tenduong"), "Camera " + i);

            // - Mã camera: lấy từ cột "Mã camera"
            const code = pick(r, new Array("macamera", "macam", "ma", "code", "id"), "CAM-" + i);

            // - Khu vực: lấy từ cột "Quận/Huyện", trống mặc định là "TP.HCM"
            const district = pick(r, new Array("quanhuyen", "quan", "huyen", "district", "khuvuc"), "TP.HCM");

            // - Trạng thái: lấy từ cột "Trạng thái" (UP / NOT_IMAGE)
            const status = pick(r, new Array("trangthai", "status", "tinhtrang"), "UP");

            // - Luồng video trực tiếp: xác định khi "Có video streaming" === "true" (không phân biệt hoa thường)
            //   và lấy link .m3u8 từ cột "URL video"
            const hasVideoFlag = pick(r, new Array("covideostreaming", "covideo", "streaming"), "").toLowerCase();
            const videoUrl = pick(r, new Array("urlvideo", "video", "streamurl", "hls"), "");
            const isLiveStream = hasVideoFlag === "true" && videoUrl !== "";

            // - Ảnh tĩnh (poster/snapshot): ưu tiên "URL hiển thị", trống mới lấy "URL snapshot"
            const displayUrl = pick(r, new Array("urlhienthi", "hienthi"), "");
            const snapshotFallbackUrl = pick(r, new Array("urlsnapshot", "snapshot", "poster", "thumbnail", "anhtinh"), "");
            const poster = displayUrl || snapshotFallbackUrl;

            const streamType = isLiveStream ? "HLS" : "SNAPSHOT";

            list.push({
                id: "cam_" + i + "_" + code.replace(/[^a-zA-Z0-9_-]/g, ""),
                name: name,
                code: code,
                district: district,
                status: status,
                streamType: streamType,
                isLiveStream: isLiveStream,
                url: isLiveStream ? videoUrl : "",
                poster: poster
            });
        }
        return list;
    }

    // =========================================================================
    // 4. ĐỌC DỮ LIỆU & CACHE sessionStorage
    // =========================================================================
    function loadFromCache() {
        try {
            const raw = sessionStorage.getItem(CONFIG.cacheKey);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
        } catch (e) {
            return null;
        }
    }

    function saveToCache(cameras) {
        try {
            sessionStorage.setItem(CONFIG.cacheKey, JSON.stringify(cameras));
        } catch (e) {
            console.warn("Không thể lưu cache cameras vào sessionStorage (có thể vượt dung lượng).", e);
        }
    }

    async function loadCameras(forceReload) {
        if (!forceReload) {
            const cached = loadFromCache();
            if (cached) {
                state.allCameras = cached;
                applyFilters();
                return;
            }
        }

        DOM.statsText.textContent = "Đang đọc file cameras.csv...";
        try {
            const response = await fetch(CONFIG.csvUrl + "?t=" + Date.now(), {
                cache: "no-store"
            });
            if (!response.ok) {
                throw new Error("HTTP " + response.status);
            }
            const buffer = await response.arrayBuffer();
            const decoder = new TextDecoder("utf-8");
            const text = decoder.decode(buffer);

            const rows = parseCSV(text);
            const cameras = mapRowsToCameras(rows);

            state.allCameras = cameras;
            saveToCache(cameras);
            applyFilters();
        } catch (err) {
            DOM.statsText.textContent =
                "Không thể tải cameras.csv (" + err.message + "). Hãy chạy qua máy chủ cục bộ (HTTP server) và đảm bảo file cameras.csv tồn tại cùng thư mục.";
            DOM.emptyState.hidden = false;
            DOM.emptyState.innerHTML =
                "<p>Lỗi khi đọc <strong>cameras.csv</strong>. Vui lòng kiểm tra file đã đặt cùng thư mục với <code>index.html</code>.</p>";
        }
    }

    // =========================================================================
    // 5. QUẢN LÝ LUỒNG HLS (CLICK-TO-PLAY, TỐI ĐA 1 LUỒNG LIVE)
    // =========================================================================
    function destroyActiveStream() {
        if (state.activeHls) {
            try {
                state.activeHls.destroy();
            } catch (e) {
                console.warn("Lỗi khi hủy HLS cũ:", e);
            }
            state.activeHls = null;
        }

        if (state.activeCardId) {
            const oldCard = document.getElementById(state.activeCardId);
            if (oldCard) {
                oldCard.classList.remove("is-playing");
                const oldVideo = oldCard.querySelector("video.camera-video");
                if (oldVideo) {
                    oldVideo.pause();
                    oldVideo.removeAttribute("src");
                    oldVideo.load();
                    oldVideo.hidden = true;
                }
                const actionBtn = oldCard.querySelector(".js-play-btn");
                if (actionBtn) {
                    actionBtn.textContent = "Xem Live";
                    actionBtn.className = "btn btn-live js-play-btn";
                }
            }
            state.activeCardId = null;
        }

        DOM.activeStreamNotice.hidden = true;
        DOM.activeStreamNotice.textContent = "";
    }

    function playLiveStream(cam, cardEl) {
        // Nếu bấm dừng chính camera đang phát
        if (state.activeCardId === cam.id) {
            destroyActiveStream();
            return;
        }

        // Hủy luồng cũ trước khi mở luồng mới
        destroyActiveStream();

        const videoEl = cardEl.querySelector("video.camera-video");
        const actionBtn = cardEl.querySelector(".js-play-btn");
        if (!videoEl) return;

        const streamUrl = TokenManager.appendTokenToUrl(cam.url, "default", "token");
        videoEl.hidden = false;
        cardEl.classList.add("is-playing");
        state.activeCardId = cam.id;

        if (actionBtn) {
            actionBtn.textContent = "Dừng";
            actionBtn.className = "btn btn-stop js-play-btn";
        }

        DOM.activeStreamNotice.hidden = false;
        DOM.activeStreamNotice.textContent = "Đang phát LIVE: " + cam.name + " (" + cam.code + ")";

        if (window.Hls && window.Hls.isSupported()) {
            const hls = new window.Hls({
                enableWorker: false,
                lowLatencyMode: true,
                backBufferLength: 30
            });
            state.activeHls = hls;

            hls.loadSource(streamUrl);
            hls.attachMedia(videoEl);

            hls.on(window.Hls.Events.MANIFEST_PARSED, function () {
                videoEl.play().catch(function () {
                    // Trình duyệt có thể yêu cầu tương tác người dùng bổ sung nếu không mute
                });
            });

            hls.on(window.Hls.Events.ERROR, function (event, data) {
                if (data && data.fatal) {
                    console.warn("Lỗi luồng HLS nghiêm trọng:", data.type, data.details);
                    destroyActiveStream();
                }
            });
        } else if (videoEl.canPlayType("application/vnd.apple.mpegurl")) {
            videoEl.src = streamUrl;
            videoEl.play().catch(function () {});
        } else {
            alert("Trình duyệt không hỗ trợ HLS (.m3u8) hoặc thiếu file cục bộ hls.min.js.");
            destroyActiveStream();
        }
    }

    // =========================================================================
    // 6. TẢI ẢNH TĨNH VỚI INTERSECTION OBSERVER & LÀM MỚI RẢI ĐỀU 30S (800ms/ẢNH)
    // =========================================================================
    function updatePosterSafely(imgEl, rawUrl) {
        if (!imgEl || !rawUrl) return;
        const loader = new Image();
        loader.referrerPolicy = "no-referrer";
        loader.onload = function () {
            if (loader.naturalWidth > CONFIG.minValidWidth) {
                imgEl.src = loader.src;
                imgEl.setAttribute("data-loaded", "true");
            }
        };
        loader.onerror = function () {
            // Giữ nguyên ảnh cũ nếu ảnh mới lỗi
        };
        // Gán trực tiếp rawUrl, KHÔNG gắn ?_ts= hoặc &t= vì CameraHandler.ashx sẽ chặn và trả về IMAGE NOT AVAILABLE
        loader.src = rawUrl;
    }

    function setupObserver() {
        if (state.observer) {
            state.observer.disconnect();
        }

        if (!("IntersectionObserver" in window)) {
            return;
        }

        state.observer = new IntersectionObserver(
            function (entries) {
                for (let i = 0; i < entries.length; i++) {
                    const entry = entries[i];
                    if (entry.isIntersecting) {
                        const img = entry.target;
                        const posterUrl = img.getAttribute("data-poster");
                        if (posterUrl && img.getAttribute("data-loaded") !== "true") {
                            updatePosterSafely(img, posterUrl);
                        }
                        img.setAttribute("data-inview", "true");
                    } else {
                        entry.target.setAttribute("data-inview", "false");
                    }
                }
            },
            {
                rootMargin: "150px 0px",
                threshold: 0.01
            }
        );
    }

    function clearRefreshQueue() {
        for (let i = 0; i < state.refreshQueueTimers.length; i++) {
            clearTimeout(state.refreshQueueTimers[i]);
        }
        state.refreshQueueTimers = new Array();
    }

    function schedulePeriodicRefresh() {
        if (state.refreshTimer) {
            clearInterval(state.refreshTimer);
        }

        state.refreshTimer = setInterval(function () {
            clearRefreshQueue();
            const images = DOM.grid.querySelectorAll('img.camera-poster[data-poster]');
            const targets = new Array();

            for (let i = 0; i < images.length; i++) {
                const img = images[i];
                const card = img.closest(".camera-card");
                const isPlaying = card && card.classList.contains("is-playing");
                const inView = img.getAttribute("data-inview") === "true";
                const rawUrl = img.getAttribute("data-poster");
                if (rawUrl && inView && !isPlaying) {
                    targets.push(img);
                }
            }

            for (let j = 0; j < targets.length; j++) {
                (function (targetImg, delay) {
                    const t = setTimeout(function () {
                        updatePosterSafely(targetImg, targetImg.getAttribute("data-poster"));
                    }, delay);
                    state.refreshQueueTimers.push(t);
                })(targets[j], j * CONFIG.refreshStaggerMs);
            }
        }, CONFIG.refreshIntervalMs);
    }

    // =========================================================================
    // 7. LỌC & HIỂN THỊ DANH SÁCH (PHÂN TRANG 12 CAMERA/TRANG)
    // =========================================================================
    function isStatusActive(statusText) {
        const s = String(statusText || "").trim().toLowerCase();
        if (
            s.indexOf("not_image") !== -1 ||
            s.indexOf("offline") !== -1 ||
            s.indexOf("lỗi") !== -1 ||
            s.indexOf("ngưng") !== -1 ||
            s.indexOf("tắt") !== -1 ||
            s.indexOf("bảo trì") !== -1
        ) {
            return false;
        }
        if (s === "up" || s.indexOf("up") !== -1) {
            return true;
        }
        return true;
    }

    function applyFilters() {
        destroyActiveStream();

        const query = DOM.searchInput.value.trim().toLowerCase();
        const filterMode = DOM.statusFilter.value;

        const filtered = new Array();
        for (let i = 0; i < state.allCameras.length; i++) {
            const cam = state.allCameras[i];
            const active = isStatusActive(cam.status);

            if (filterMode === "active" && !active) continue;
            if (filterMode === "stream" && !cam.isLiveStream) continue;

            if (query) {
                const haystack = (cam.name + " " + cam.code + " " + cam.district).toLowerCase();
                if (haystack.indexOf(query) === -1) continue;
            }
            filtered.push(cam);
        }

        state.filteredCameras = filtered;
        state.renderedCount = 0;
        DOM.grid.innerHTML = "";

        if (filtered.length === 0) {
            DOM.emptyState.hidden = false;
            DOM.loadMoreBtn.hidden = true;
        } else {
            DOM.emptyState.hidden = true;
            renderNextPage();
        }

        updateStats();
    }

    function updateStats() {
        DOM.statsText.textContent =
            "Hiển thị " +
            state.renderedCount +
            " / " +
            state.filteredCameras.length +
            " camera phù hợp (Tổng: " +
            state.allCameras.length +
            ")";
    }

    function createCameraCard(cam) {
        const card = document.createElement("article");
        card.className = "camera-card";
        card.id = cam.id;

        const media = document.createElement("div");
        media.className = "media-container";

        // Nhãn loại luồng
        const badge = document.createElement("span");
        const active = isStatusActive(cam.status);
        if (!active) {
            badge.className = "badge badge-offline";
            badge.textContent = "Offline";
        } else if (cam.isLiveStream) {
            badge.className = "badge badge-live";
            badge.textContent = "LIVE (.m3u8)";
        } else {
            badge.className = "badge badge-snapshot";
            badge.textContent = cam.streamType || "Ảnh tĩnh";
        }
        media.appendChild(badge);

        // Ảnh tĩnh (poster) tải qua IntersectionObserver
        const img = document.createElement("img");
        img.className = "camera-poster";
        img.alt = cam.name;
        img.src = PLACEHOLDER_SVG;
        img.referrerPolicy = "no-referrer";
        if (cam.poster) {
            img.setAttribute("data-poster", cam.poster);
        }
        media.appendChild(img);

        if (state.observer) {
            state.observer.observe(img);
        } else if (cam.poster) {
            updatePosterSafely(img, cam.poster);
        }

        // Thẻ video chỉ kích hoạt khi bấm Xem Live
        if (cam.isLiveStream && cam.url) {
            const video = document.createElement("video");
            video.className = "camera-video";
            video.controls = true;
            video.playsInline = true;
            video.preload = "none";
            video.hidden = true;
            media.appendChild(video);

            const overlay = document.createElement("div");
            overlay.className = "media-overlay";

            const playBtn = document.createElement("button");
            playBtn.type = "button";
            playBtn.className = "btn btn-live js-play-btn";
            playBtn.textContent = "Xem Live";
            playBtn.addEventListener("click", function () {
                playLiveStream(cam, card);
            });

            overlay.appendChild(playBtn);
            media.appendChild(overlay);
        }

        card.appendChild(media);

        // Phần thông tin camera
        const body = document.createElement("div");
        body.className = "card-body";

        const title = document.createElement("h2");
        title.className = "card-title";
        title.textContent = cam.name;
        body.appendChild(title);

        const meta = document.createElement("div");
        meta.className = "card-meta";

        const districtSpan = document.createElement("span");
        districtSpan.textContent = cam.district;

        const codeSpan = document.createElement("span");
        codeSpan.className = "card-code";
        codeSpan.textContent = cam.code;

        meta.appendChild(districtSpan);
        meta.appendChild(codeSpan);
        body.appendChild(meta);

        const statusEl = document.createElement("div");
        statusEl.className = "card-status " + (active ? "online" : "offline");
        statusEl.textContent = active ? "Đang hoạt động (" + cam.status + ")" : "Offline (" + cam.status + ")";
        body.appendChild(statusEl);

        card.appendChild(body);
        return card;
    }

    function renderNextPage() {
        const start = state.renderedCount;
        const end = Math.min(start + CONFIG.pageSize, state.filteredCameras.length);
        const fragment = document.createDocumentFragment();

        for (let i = start; i < end; i++) {
            fragment.appendChild(createCameraCard(state.filteredCameras[i]));
        }

        DOM.grid.appendChild(fragment);
        state.renderedCount = end;

        DOM.loadMoreBtn.hidden = state.renderedCount >= state.filteredCameras.length;
        updateStats();
    }

    // =========================================================================
    // 8. KHỞI TẠO SỰ KIỆN
    // =========================================================================
    function bindEvents() {
        let searchDebounce = null;
        DOM.searchInput.addEventListener("input", function () {
            clearTimeout(searchDebounce);
            searchDebounce = setTimeout(applyFilters, 180);
        });

        DOM.statusFilter.addEventListener("change", applyFilters);
        DOM.loadMoreBtn.addEventListener("click", renderNextPage);
        DOM.reloadDataBtn.addEventListener("click", function () {
            sessionStorage.removeItem(CONFIG.cacheKey);
            loadCameras(true);
        });

        window.addEventListener("beforeunload", function () {
            destroyActiveStream();
            clearRefreshQueue();
        });
    }

    function init() {
        setupObserver();
        bindEvents();
        schedulePeriodicRefresh();
        loadCameras(false);
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
})();
