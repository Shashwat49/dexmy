import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Room, RoomEvent, Track } from "livekit-client";
import api from "../api/client";
import { useAuth } from "../context/AuthContext";
import "./Classroom.css";
import ClassReviewModal from "../components/ClassReviewModal";

const attachMedia = (track, containerId, muted = false) => {
  if (!track) return null;
  const box = document.getElementById(containerId);
  if (!box) {
    if (containerId === "remote-screen" || containerId === "local-screen") {
      console.error("[Dexmy screen share] Screen overlay container is missing", { containerId });
    }
    return null;
  }
  const isScreenContainer = containerId === "remote-screen" || containerId === "local-screen";
  const selector = track.kind === Track.Kind.Video ? "video" : "audio";
  const trackSid = track.sid || track.publication?.trackSid || "";
  const existing = Array.from(box.querySelectorAll(selector));
  // Screen-share video elements are declared in React and kept mounted. Reusing
  // that stable element avoids imperative children being lost during rerenders.
  const el = isScreenContainer ? box.querySelector("video") : null;
  const sameTrack = trackSid ? existing.find((item) => item.dataset.dexmyTrackSid === trackSid) : null;
  if (sameTrack) {
    sameTrack.muted = muted;
    sameTrack.autoplay = true;
    sameTrack.playsInline = true;
    if (isScreenContainer) {
      box.style.removeProperty("display");
      box.dataset.active = "true";
    }
    return sameTrack;
  }
  if (isScreenContainer && el) {
    if (el.dataset.dexmyTrackSid && el.dataset.dexmyTrackSid !== trackSid) {
      el.srcObject = null;
      delete el.dataset.dexmyTrackSid;
    }
  } else {
    existing.forEach((item) => item.remove());
  }
  const attached = track.attach(el || undefined);
  attached.autoplay = true;
  attached.playsInline = true;
  attached.muted = muted;
  if (trackSid) attached.dataset.dexmyTrackSid = trackSid;
  if (track.kind === Track.Kind.Video) {
    attached.className = "absolute inset-0 w-full h-full object-contain bg-black";
  }
  if (isScreenContainer) {
    box.dataset.dexmyScreenTrackSid = trackSid;
    // Older cleanup code could leave an inline `display: none !important`,
    // which overrides the active-state CSS even after the track is attached.
    box.style.removeProperty("display");
    box.dataset.active = "true";
    attached.addEventListener("loadedmetadata", () => console.info("[Dexmy screen share] Remote video metadata", {
      containerId, videoWidth: attached.videoWidth, videoHeight: attached.videoHeight, readyState: attached.readyState,
    }), { once: true });
    attached.addEventListener("playing", () => console.info("[Dexmy screen share] Remote video playing", {
      containerId, videoWidth: attached.videoWidth, videoHeight: attached.videoHeight,
    }), { once: true });
  } else {
    box.appendChild(attached);
  }
  return attached;
};

const clearScreenOverlay = (containerId) => {
  const box = document.getElementById(containerId);
  if (!box) return;
  const video = box.querySelector("video");
  if (video) {
    video.pause();
    video.srcObject = null;
    delete video.dataset.dexmyTrackSid;
  }
  box.dataset.active = "false";
  delete box.dataset.dexmyScreenTrackSid;
  box.style.removeProperty("display");
};

const detachMedia = (track, publication) => {
  const sid = track?.sid || publication?.trackSid || "";
  const screenBox = Array.from(document.querySelectorAll("#remote-screen, #local-screen"))
    .find((box) => (sid && box.dataset.dexmyScreenTrackSid === sid) ||
      (publication?.source === Track.Source.ScreenShare && box.id === (publication?.participant?.isLocal ? "local-screen" : "remote-screen")));
  if (screenBox) {
    const video = screenBox.querySelector("video");
    if (video) {
      try { track?.detach(video); } catch { }
      video.pause();
      video.srcObject = null;
      delete video.dataset.dexmyTrackSid;
    } else {
      track?.detach();
    }
    screenBox.dataset.active = "false";
    delete screenBox.dataset.dexmyScreenTrackSid;
    return;
  }
  track?.detach().forEach((el) => el.remove());
  // Clean up legacy screen elements if a track was attached before this layout mounted.
  if (sid) document.querySelectorAll(`[data-dexmy-track-sid="${sid}"]`).forEach((el) => el.remove());
};

const W = 1600, H = 900;
const CONTROL_TOPIC = "dexmy-classroom-control";
const LIVE_TOPIC = "dexmy-whiteboard-live";
const CHAT_TOPIC = "dexmy-classroom-chat";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const whiteboardGeometry = (stroke) => {
  if (!stroke) return null;
  const points = Array.isArray(stroke.points) ? stroke.points : [];
  return { id: stroke.id, tool: stroke.tool, pointCount: points.length, first: points[0] || null, last: points.length ? points[points.length - 1] : null, revision: Number(stroke._whiteboard_revision) || 0, baseRevision: Number(stroke._whiteboard_base_revision) || 0 };
};
const whiteboardTrace = (event, details = {}) => {
  if (typeof window === "undefined" || new URLSearchParams(window.location.search).get("debugWhiteboard") !== "1") return;
  console.debug("[Dexmy whiteboard trace]", { at: Date.now(), event, ...details });
};
const TOOLS = [["pen", "Pen"], ["highlighter", "Highlight"], ["line", "Line"], ["arrow", "Arrow"], ["rect", "Rectangle"], ["circle", "Circle"], ["eraser", "Eraser"]];
const ToolIcon = ({ id, size = 17 }) => {
  const props = { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.9, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true };
  if (id === "pen") return <svg {...props}><path d="m4 20 4.5-1 10.8-10.8a2.1 2.1 0 0 0-3-3L5.5 16 4 20Z" /><path d="m14.5 6.5 3 3" /></svg>;
  if (id === "highlighter") return <svg {...props}><path d="m4 20 4-1 10.5-10.5a2.1 2.1 0 0 0-3-3L5 16l-1 4Z" /><path d="m13.5 7.5 3 3" /><path d="M4 20h8" /></svg>;
  if (id === "line") return <svg {...props}><path d="m5 19 14-14" /></svg>;
  if (id === "arrow") return <svg {...props}><path d="M5 19 19 5" /><path d="M9 5h10v10" /></svg>;
  if (id === "rect") return <svg {...props}><rect x="4" y="5" width="16" height="14" rx="1.5" /></svg>;
  if (id === "circle") return <svg {...props}><circle cx="12" cy="12" r="7" /></svg>;
  if (id === "text") return <svg {...props}><path d="M5 5h14M12 5v14M8 19h8" /></svg>;
  if (id === "eraser") return <svg {...props}><path d="m7 16 8.8-8.8a2.1 2.1 0 0 1 3 3L10 19H6a2 2 0 0 1-1.4-3.4L7 13" /><path d="M10 19h9" /></svg>;
  if (id === "undo") return <svg {...props}><path d="M9 7 4 12l5 5" /><path d="M4 12h9a7 7 0 0 1 7 7" /></svg>;
  if (id === "clear") return <svg {...props}><path d="M4 7h16" /><path d="M9 7V4h6v3M7 7l1 13h8l1-13" /></svg>;
  if (id === "grid") return <svg {...props}><rect x="4" y="4" width="6" height="6" /><rect x="14" y="4" width="6" height="6" /><rect x="4" y="14" width="6" height="6" /><rect x="14" y="14" width="6" height="6" /></svg>;
  if (id === "slide") return <svg {...props}><rect x="3" y="4" width="18" height="14" rx="2" /><path d="M8 21h8M12 18v3" /></svg>;
  if (id === "permissions") return <svg {...props}><path d="M12 3 5 6v5c0 4.4 2.8 8.3 7 10 4.2-1.7 7-5.6 7-10V6l-7-3Z" /><path d="m9 12 2 2 4-4" /></svg>;
  if (id === "collapse") return <svg {...props}><path d="m9 6 6 6-6 6" /></svg>;
  if (id === "expand") return <svg {...props}><path d="m15 6-6 6 6 6" /></svg>;
  if (id === "film") return <svg {...props}><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M7 5v14M17 5v14M3 9h4M17 9h4M3 15h4M17 15h4" /></svg>;
  return null;
};

const DRAW_TOOLS = new Set(TOOLS.map(([id]) => id));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// Hit-test the rendered geometry, not just a stroke's endpoints. The eraser
// removes one complete stroke object, so pen/highlighter paths and shapes are
// deleted atomically and the same geometry is used by the text-edit tool.
const pointSegmentDistance = (point, start, end) => {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  if (!lengthSquared) return Math.hypot(point.x - start.x, point.y - start.y);
  const t = clamp(((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared, 0, 1);
  return Math.hypot(point.x - (start.x + t * dx), point.y - (start.y + t * dy));
};

const strokeHit = (stroke, point) => {
  const points = Array.isArray(stroke?.points) ? stroke.points : [];
  if (!points.length || !point) return false;
  const first = points[0];
  const last = points[points.length - 1];
  const tool = stroke.tool;
  const width = Math.max(1, Number(stroke.width) || 3) * (tool === "highlighter" ? 4 : 1);
  const tolerance = Math.max(8, width / 2 + 6);
  const nearSegment = (start, end) => pointSegmentDistance(point, start, end) <= tolerance;

  if (tool === "text") {
    const fontSize = Math.max(18, (Number(stroke.width) || 3) * 6);
    const textWidth = Math.max(fontSize * 0.6, String(stroke.text || "Text").length * fontSize * 0.6);
    return point.x >= first.x - tolerance &&
      point.x <= first.x + textWidth + tolerance &&
      point.y >= first.y - fontSize - tolerance &&
      point.y <= first.y + fontSize * 0.35 + tolerance;
  }

  if (tool === "sticky") {
    const left = Math.min(first.x, last.x);
    const right = Math.max(first.x + 160, last.x);
    const top = Math.min(first.y, last.y);
    const bottom = Math.max(first.y + 100, last.y);
    return point.x >= left - tolerance && point.x <= right + tolerance &&
      point.y >= top - tolerance && point.y <= bottom + tolerance;
  }

  if (tool === "rect") {
    const left = Math.min(first.x, last.x), right = Math.max(first.x, last.x);
    const top = Math.min(first.y, last.y), bottom = Math.max(first.y, last.y);
    const corners = [{ x: left, y: top }, { x: right, y: top }, { x: right, y: bottom }, { x: left, y: bottom }];
    return corners.some((corner, index) => nearSegment(corner, corners[(index + 1) % corners.length]));
  }

  if (tool === "circle") {
    const radius = Math.hypot(last.x - first.x, last.y - first.y);
    return Math.abs(Math.hypot(point.x - first.x, point.y - first.y) - radius) <= tolerance;
  }

  // Pen/highlighter paths may contain many points; line and arrow geometry
  // uses the same segment-distance test (including a single-point tap).
  if (points.length === 1) return Math.hypot(point.x - first.x, point.y - first.y) <= tolerance;
  for (let index = 1; index < points.length; index += 1) {
    if (nearSegment(points[index - 1], points[index])) return true;
  }
  return false;
};
const newId = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
const makeWhiteboardPage = (page_number = 1) => ({ page_id: newId(), page_number, page_type: "whiteboard", image_url: null });
const normalizePages = (pages) => (pages?.length ? pages : [makeWhiteboardPage(1)]).map((p, i) => ({ ...p, page_id: p.page_id || newId(), page_number: i + 1, page_type: p.page_type || (p.image_url ? "pdf" : "whiteboard") }));

function PageThumbnail({ page, strokes, number, active, canSelect, canDelete, onSelect, onDelete, version }) {
  const canvasRef = useRef(null);
  const [imageSize, setImageSize] = useState(null);
  useEffect(() => {
    if (!page.image_url) { setImageSize(null); return; }
    let cancelled = false;
    const image = new Image();
    image.onload = () => { if (!cancelled) setImageSize({ width: image.naturalWidth, height: image.naturalHeight }); };
    image.src = page.image_url;
    return () => { cancelled = true; };
  }, [page.image_url]);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const width = canvas.width, height = canvas.height;
    ctx.clearRect(0, 0, width, height);
    if (!page.image_url) {
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, width, height);
    }
    let cancelled = false;
    const drawStrokes = () => {
      if (cancelled) return;
      const fitScale = imageSize?.width && imageSize?.height ? Math.min(width / imageSize.width, height / imageSize.height) : Math.min(width / W, height / H);
      const contentWidth = imageSize?.width ? imageSize.width * fitScale : width;
      const contentHeight = imageSize?.height ? imageSize.height * fitScale : height;
      const contentX = (width - contentWidth) / 2, contentY = (height - contentHeight) / 2;
      ctx.save();
      ctx.beginPath(); ctx.rect(contentX, contentY, contentWidth, contentHeight); ctx.clip();
      ctx.translate(contentX, contentY);
      ctx.scale(contentWidth / W, contentHeight / H);
      (strokes || []).forEach((stroke) => {
        const points = stroke.points || [];
        if (!points.length) return;
        const first = points[0], last = points[points.length - 1];
        ctx.save();
        ctx.strokeStyle = stroke.tool === "eraser" ? "#fff" : (stroke.color || "#111827");
        ctx.fillStyle = stroke.color || "#111827";
        ctx.lineWidth = Math.max(2, (stroke.width || 3) * (stroke.tool === "highlighter" ? 4 : 1));
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        if (["pen", "highlighter", "eraser"].includes(stroke.tool)) {
          ctx.beginPath();
          points.forEach((point, index) => index ? ctx.lineTo(point.x, point.y) : ctx.moveTo(point.x, point.y));
          ctx.stroke();
        } else if (["line", "arrow"].includes(stroke.tool)) {
          ctx.beginPath(); ctx.moveTo(first.x, first.y); ctx.lineTo(last.x, last.y); ctx.stroke();
        } else if (stroke.tool === "rect") {
          ctx.strokeRect(first.x, first.y, last.x - first.x, last.y - first.y);
        } else if (stroke.tool === "circle") {
          ctx.beginPath(); ctx.arc(first.x, first.y, Math.hypot(last.x - first.x, last.y - first.y), 0, Math.PI * 2); ctx.stroke();
        } else if (stroke.tool === "text") {
          ctx.font = "48px sans-serif"; ctx.fillText(stroke.text || "Text", first.x, first.y);
        } else if (stroke.tool === "sticky") {
          ctx.fillStyle = "#fff7a8"; ctx.fillRect(first.x, first.y, Math.max(160, last.x - first.x), Math.max(100, last.y - first.y));
        }
        ctx.restore();
      });
      ctx.restore();
    };
    drawStrokes();
    return () => { cancelled = true; };
  }, [page.image_url, strokes, version, imageSize]);
  return <div className={`relative shrink-0 w-[144px] rounded-lg border overflow-hidden bg-white transition-colors ${active ? "border-red-500 ring-2 ring-red-500/40" : "border-white/15"}`}>
    <button type="button" disabled={!canSelect} onClick={onSelect} title={`Go to page ${number}`} className="relative block w-full aspect-video bg-white disabled:cursor-default">
      {page.image_url && <img src={page.image_url} alt={`Preview of page ${number}`} loading="lazy" draggable="false" className="absolute inset-0 w-full h-full object-contain pointer-events-none" />}
      <canvas ref={canvasRef} width={240} height={135} className="absolute inset-0 block w-full h-full pointer-events-none" />
    </button>
    <span className="absolute right-1 bottom-1 min-w-6 h-6 px-1 rounded-md bg-black/80 text-white text-[11px] font-semibold grid place-items-center">{number}</span>
    {canDelete && <button type="button" title={`Delete page ${number}`} aria-label={`Delete page ${number}`} onClick={(event) => { event.stopPropagation(); onDelete(); }} className="absolute right-1 top-1 w-6 h-6 rounded-md bg-red-600 text-white text-sm font-bold shadow hover:bg-red-500">×</button>}
  </div>;
}

export default function Classroom() {
  const { user } = useAuth(); const { sessionId } = useParams(); const navigate = useNavigate();
  const isTeacher = user?.role === "teacher";
  const canvasRef = useRef(null), wsRef = useRef(null), roomRef = useRef(null), drawRef = useRef(null), drawBaseRef = useRef(null);
  const slidesRef = useRef([makeWhiteboardPage(1)]), strokesByPageRef = useRef(new Map()), slideRef = useRef(1);
  const liveRef = useRef(new Map()), committedRef = useRef(new Set()), pendingLiveRef = useRef(null), snapshotTimerRef = useRef(null), disposedRef = useRef(false), imageCacheRef = useRef(new Map()), reliableStrokeTimerRef = useRef(null), slideControlActiveRef = useRef(false);
  const whiteboardPreviewRevisionRef = useRef(0);
  const lastShapePreviewPublishedAtRef = useRef(0);
  const mediaBusyRef = useRef(false);
  const whiteboardStateInitializedRef = useRef(false);
  const whiteboardQueueRef = useRef(new Map());
  const whiteboardSentOnSocketRef = useRef(new Set());
  const whiteboardInFlightActionRef = useRef(null);
  const whiteboardAckTimerRef = useRef(null);
  const snapshotSavedWaitersRef = useRef(new Map());
  const pendingSnapshotPromisesRef = useRef([]);
  // Track local edits so a delayed acknowledgement cannot roll a newer drag back.
  const localStrokeEditGenerationRef = useRef(new Map());
  const whiteboardActionEditVersionRef = useRef(new Map());
  const seenWhiteboardActionIdsRef = useRef(new Set()), deletedStrokeIdsRef = useRef(new Set());
  const undoHistoryRef = useRef([]);
  const undoHistoryIdsRef = useRef(new Set());
  const pendingSlideIdsRef = useRef(new Set());
  const confirmedPageIdsRef = useRef(new Set());
  const deletedPageIdsRef = useRef(new Set());
  const slidePersistenceQueueRef = useRef(Promise.resolve());
  const chatMessageIdsRef = useRef(new Set());
  const micStateRef = useRef(false);
  const cameraStateRef = useRef(false);
  const gridRef = useRef(false);
  const [status, setStatus] = useState("Connecting…"), [notice, setNotice] = useState(""), [tool, setTool] = useState("pen"), [color, setColor] = useState("#111827"), [width, setWidth] = useState(3), [grid, setGrid] = useState(false);
  const [toolbarCollapsed, setToolbarCollapsed] = useState(false), [filmstripCollapsed, setFilmstripCollapsed] = useState(false);
  const [whiteboardReady, setWhiteboardReady] = useState(false);
  const [slides, setSlides] = useState(() => [makeWhiteboardPage(1)]), [slide, setSlide] = useState(1), [chat, setChat] = useState([]), [message, setMessage] = useState("");
  const [chatImagePreview, setChatImagePreview] = useState(null), [chatImageZoom, setChatImageZoom] = useState(1), [chatUpload, setChatUpload] = useState(null);
  const [thumbnailVersion, setThumbnailVersion] = useState(0), [whiteboardCanvasEpoch, setWhiteboardCanvasEpoch] = useState(0);
  const [textModal, setTextModal] = useState(null), [textDraft, setTextDraft] = useState("");
  const [screenShareReady, setScreenShareReady] = useState(true);
  const activeBackground = slides[slide - 1]?.image_url || null;
  const [backgroundSize, setBackgroundSize] = useState(null);
  const backgroundSizeRef = useRef(null);
  backgroundSizeRef.current = backgroundSize;
  const [mic, setMic] = useState(false), [camera, setCamera] = useState(false), [screen, setScreen] = useState(false), [remoteScreen, setRemoteScreen] = useState(false), [studentId, setStudentId] = useState(null), [peerName, setPeerName] = useState("");
  const [floatingPosition, setFloatingPosition] = useState({ right: 20, top: 76 });
  const floatingDragRef = useRef(null);
  const pipWindowRef = useRef(null);
  const pipSyncIntervalRef = useRef(null);
  const pipVisibilityHandlerRef = useRef(null);
  const [pipOpen, setPipOpen] = useState(false);
  const screenStateRef = useRef(false);
  const pipPreparingForShareRef = useRef(false);
  screenStateRef.current = screen;
  const [permissions, setPermissions] = useState({ mic: true, camera: true, annotate: false, screen_share: true }), [ending, setEnding] = useState(false), [notesUrl, setNotesUrl] = useState(null), [timer, setTimer] = useState(null), [deadline, setDeadline] = useState(null), [timerRunning, setTimerRunning] = useState(false), [extensionUsed, setExtensionUsed] = useState(false);
  const permissionsRef = useRef(permissions);
  permissionsRef.current = permissions;
  const [classTitle, setClassTitle] = useState("Class"), [showPermissions, setShowPermissions] = useState(false), [confirmEnd, setConfirmEnd] = useState(false), [showNoShowPrompt, setShowNoShowPrompt] = useState(false), [showReview, setShowReview] = useState(false);
  const classFinalizedRef = useRef(false);
  const [hasEntered, setHasEntered] = useState(false), [cameraDevices, setCameraDevices] = useState([]), [microphoneDevices, setMicrophoneDevices] = useState([]), [selectedCameraId, setSelectedCameraId] = useState(""), [selectedMicrophoneId, setSelectedMicrophoneId] = useState(""), [deviceError, setDeviceError] = useState("");
  const previewRef = useRef(null), previewStreamRef = useRef(null);
  const screenShareActive = screen || remoteScreen;
  const handleFloatingPointerDown = (event) => {
    if (event.button !== 0) return;
    floatingDragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, right: floatingPosition.right, top: floatingPosition.top };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  };
  const handleFloatingPointerMove = (event) => {
    const drag = floatingDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setFloatingPosition({
      right: clamp(drag.right - (event.clientX - drag.x), 8, Math.max(8, window.innerWidth - 300)),
      top: clamp(drag.top + (event.clientY - drag.y), 8, Math.max(8, window.innerHeight - 180)),
    });
  };
  const stopFloatingDrag = () => { floatingDragRef.current = null; };

  // Prepare the browser PiP window from the screen-share click (a user gesture is
  // required by Chromium). Keep it minimized while the classroom tab is active.
  const openClassroomPictureInPicture = async () => {
    if (!screenStateRef.current && !pipPreparingForShareRef.current) return;
    if (pipWindowRef.current && !pipWindowRef.current.closed) return;
    if (!window.documentPictureInPicture?.requestWindow) {
      setNotice("Automatic floating video requires the latest desktop Google Chrome or Microsoft Edge.");
      return;
    }
    try {
      const pipWindow = await window.documentPictureInPicture.requestWindow({ width: 360, height: 460 });
      pipWindowRef.current = pipWindow;
      const pipDoc = pipWindow.document;
      pipDoc.documentElement.style.cssText = "height:100%;background:#0F1D17;";
      pipDoc.body.style.cssText = "margin:0;padding:8px;box-sizing:border-box;height:100%;background:#0F1D17;color:#F2ECDD;font:13px Arial,sans-serif;display:flex;flex-direction:column;gap:8px;";
      const heading = pipDoc.createElement("div");
      heading.textContent = "Dexmy Classroom";
      heading.style.cssText = "font-weight:700;font-size:13px;padding:2px;";
      pipDoc.body.appendChild(heading);
      const createTile = (id, label) => {
        const tile = pipDoc.createElement("section");
        tile.style.cssText = "position:relative;flex:1;min-height:0;border:1px solid rgba(255,255,255,.28);border-radius:10px;overflow:hidden;background:#152922;";
        const video = pipDoc.createElement("video");
        video.autoplay = true;
        video.playsInline = true;
        video.muted = true;
        video.style.cssText = "position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#24543f;";
        video.dataset.dexmyPipSource = id;
        video.dataset.dexmyPipName = label;
        const placeholder = pipDoc.createElement("div");
        placeholder.textContent = label;
        placeholder.style.cssText = "position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:16px;text-align:center;color:#fff;font-size:17px;font-weight:700;background:#24543f;";
        placeholder.dataset.dexmyPipPlaceholder = "true";
        const caption = pipDoc.createElement("div");
        caption.textContent = label;
        caption.style.cssText = "position:absolute;left:7px;bottom:7px;padding:4px 7px;border-radius:6px;background:#102c20d9;color:#fff;font-size:11px;font-weight:600;";
        tile.append(video, placeholder, caption);
        pipDoc.body.appendChild(tile);
      };
      createTile("local-video", isTeacher ? localVideoName : remoteVideoName);
      createTile("remote-video", isTeacher ? remoteVideoName : localVideoName);

      const controls = pipDoc.createElement("div");
      controls.style.cssText = "display:flex;gap:6px;flex-wrap:wrap;";
      [["mic", "Mute"], ["camera", "Camera off"], ["screen", "Stop sharing"]].forEach(([kind, label]) => {
        const button = pipDoc.createElement("button");
        button.type = "button";
        button.dataset.dexmyPipControl = kind;
        button.textContent = label;
        button.style.cssText = "flex:1;min-width:82px;padding:9px 5px;border:1px solid #475569;border-radius:8px;background:#1e293b;color:#fff;font-size:11px;font-weight:600;";
        button.addEventListener("click", () => { void media(kind); });
        controls.appendChild(button);
      });
      pipDoc.body.appendChild(controls);

      // The remote audio track is attached by LiveKit in the classroom DOM.
      // Mirror its MediaStream into PiP so audio continues when the tab is hidden.
      const pipAudio = pipDoc.createElement("audio");
      pipAudio.autoplay = true;
      pipAudio.style.display = "none";
      pipDoc.body.appendChild(pipAudio);

      const setPipVisibility = () => {
        if (!pipWindowRef.current || pipWindowRef.current.closed) return;
        const showPip = document.visibilityState === "hidden" && screenStateRef.current;
        pipWindow.resizeTo(showPip ? 360 : 1, showPip ? 460 : 1);
        pipDoc.documentElement.style.visibility = showPip ? "visible" : "hidden";
        pipDoc.body.style.visibility = showPip ? "visible" : "hidden";
      };
      const syncVideos = () => {
        if (!pipWindowRef.current || pipWindowRef.current.closed) return;
        pipDoc.querySelectorAll("video[data-dexmy-pip-source]").forEach((pipVideo) => {
          const source = document.getElementById(pipVideo.dataset.dexmyPipSource)?.querySelector("video");
          const stream = source?.srcObject || null;
          if (pipVideo.srcObject !== stream) {
            pipVideo.srcObject = stream;
            if (stream) pipVideo.play().catch(() => {});
            else pipVideo.pause();
          }
          const hasLiveVideo = Boolean(stream?.getVideoTracks?.().some((track) => track.readyState === "live" && track.enabled));
          pipVideo.style.visibility = hasLiveVideo ? "visible" : "hidden";
          const placeholder = pipVideo.parentElement?.querySelector('[data-dexmy-pip-placeholder="true"]');
          if (placeholder) {
            placeholder.textContent = pipVideo.dataset.dexmyPipName || "Participant";
            placeholder.style.display = hasLiveVideo ? "none" : "flex";
          }
          const caption = pipVideo.parentElement?.querySelector("div:not([data-dexmy-pip-placeholder])");
          if (caption) caption.textContent = pipVideo.dataset.dexmyPipName || "Participant";
        });
        const remoteAudio = document.querySelector("#remote-audio audio");
        const audioStream = remoteAudio?.srcObject || null;
        if (pipAudio.srcObject !== audioStream) {
          pipAudio.srcObject = audioStream;
          if (audioStream) pipAudio.play().catch(() => {});
          else pipAudio.pause();
        }
        const labels = {
          mic: micStateRef.current ? "Mute mic" : "Unmute mic",
          camera: cameraStateRef.current ? "Camera off" : "Camera on",
          screen: "Stop sharing",
        };
        controls.querySelectorAll("button[data-dexmy-pip-control]").forEach((button) => {
          const kind = button.dataset.dexmyPipControl;
          button.textContent = labels[kind];
          button.disabled = kind === "screen" ? !screen : false;
        });
      };
      pipVisibilityHandlerRef.current = setPipVisibility;
      document.addEventListener("visibilitychange", setPipVisibility);
      syncVideos();
      pipWindow.resizeTo(1, 1);
      pipDoc.documentElement.style.visibility = "hidden";
      pipDoc.body.style.visibility = "hidden";
      pipSyncIntervalRef.current = window.setInterval(syncVideos, 350);
      pipWindow.addEventListener("pagehide", () => {
        document.removeEventListener("visibilitychange", setPipVisibility);
        pipVisibilityHandlerRef.current = null;
        if (pipSyncIntervalRef.current) window.clearInterval(pipSyncIntervalRef.current);
        pipSyncIntervalRef.current = null;
        pipWindowRef.current = null;
        setPipOpen(false);
      }, { once: true });
      setPipOpen(true);
    } catch (error) {
      console.error("[Dexmy PiP] Unable to prepare floating classroom window", error);
      setNotice("Dexmy could not prepare the floating classroom window. Please allow Picture-in-Picture access and try again.");
    }
  };
  // Browser-initiated Auto PiP opens the conference window on tab occlusion.
  // This requires a supported Chromium version and the site's Auto PiP permission.
  useEffect(() => {
    if (!screen || !hasEntered || !navigator.mediaSession?.setActionHandler) return undefined;
    const handleAutoPictureInPicture = (details) => {
      const reason = details?.reason || details?.enterPictureInPictureReason;
      if (document.visibilityState !== "hidden" || !screenStateRef.current) return;
      if (reason && reason !== "contentoccluded" && reason !== "useraction") return;
      void openClassroomPictureInPicture();
    };
    try {
      navigator.mediaSession.setActionHandler("enterpictureinpicture", handleAutoPictureInPicture);
    } catch (error) {
      console.info("[Dexmy PiP] Automatic PiP is not available in this browser", error);
    }
    return () => {
      try { navigator.mediaSession.setActionHandler("enterpictureinpicture", null); } catch { }
    };
  }, [screen, hasEntered]);
  useEffect(() => { let cancelled = false; const prepareDevices = async () => { try { let stream; try { stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true }); previewStreamRef.current = stream; if (previewRef.current) previewRef.current.srcObject = stream; } catch (error) { setDeviceError(error?.message || "Allow camera and microphone access to choose devices."); } const devices = await navigator.mediaDevices.enumerateDevices(); if (cancelled) { stream?.getTracks().forEach((track) => track.stop()); return; } const cameras = devices.filter((device) => device.kind === "videoinput"); const microphones = devices.filter((device) => device.kind === "audioinput"); setCameraDevices(cameras); setMicrophoneDevices(microphones); setSelectedCameraId((current) => current || cameras[0]?.deviceId || ""); setSelectedMicrophoneId((current) => current || microphones[0]?.deviceId || ""); } catch (error) { if (!cancelled) setDeviceError(error?.message || "Unable to list media devices."); } }; prepareDevices(); return () => { cancelled = true; previewStreamRef.current?.getTracks().forEach((track) => track.stop()); previewStreamRef.current = null; }; }, []);
  useEffect(() => { if (hasEntered || (!selectedCameraId && !selectedMicrophoneId)) return; let cancelled = false; let stream; const updatePreview = async () => { try { stream = await navigator.mediaDevices.getUserMedia({ video: selectedCameraId ? { deviceId: { exact: selectedCameraId } } : true, audio: selectedMicrophoneId ? { deviceId: { exact: selectedMicrophoneId } } : true }); if (cancelled) { stream.getTracks().forEach((track) => track.stop()); return; } previewStreamRef.current?.getTracks().forEach((track) => track.stop()); previewStreamRef.current = stream; if (previewRef.current) previewRef.current.srcObject = stream; } catch (error) { if (!cancelled) setDeviceError(error?.message || "Could not preview the selected devices."); } }; updatePreview(); return () => { cancelled = true; if (stream) stream.getTracks().forEach((track) => track.stop()); }; }, [selectedCameraId, selectedMicrophoneId, hasEntered]);
  const enterClassroom = () => { previewStreamRef.current?.getTracks().forEach((track) => track.stop()); previewStreamRef.current = null; setHasEntered(true); };
  const wsUrl = useMemo(() => { const base = import.meta.env.VITE_API_BASE_URL; if (!base || !sessionId) return null; const url = new URL(base); url.protocol = url.protocol === "https:" ? "wss:" : "ws:"; return `${url.origin}/ws/classroom/${sessionId}`; }, [sessionId]);
  const canAnnotate = whiteboardReady && (isTeacher || permissions.annotate);
  const canManageWhiteboard = whiteboardReady && isTeacher;
  const recordUndoEntry = (entry) => {
    const id = entry.action_id || `${entry.kind}:${entry.page_id}:${entry.stroke?.id || entry.strokes?.map((item) => item.stroke?.id).join(",")}`;
    if (!id || undoHistoryIdsRef.current.has(id)) return;
    undoHistoryIdsRef.current.add(id);
    undoHistoryRef.current.push({ ...entry, id });
  };
  const removeUndoEntry = (id) => {
    if (!id) return;
    const index = undoHistoryRef.current.findIndex((entry) => entry.id === id);
    if (index >= 0) undoHistoryRef.current.splice(index, 1);
  };
  useEffect(() => { slidesRef.current = slides; }, [slides]); useEffect(() => { slideRef.current = slide; }, [slide]);
  useEffect(() => { gridRef.current = grid; }, [grid]);
  useEffect(() => {
    if (!activeBackground) { setBackgroundSize(null); return; }
    let cancelled = false;
    let image = imageCacheRef.current.get(activeBackground);
    if (!image) { image = new Image(); imageCacheRef.current.set(activeBackground, image); }
    const updateSize = () => {
      if (!cancelled && image.naturalWidth > 0 && image.naturalHeight > 0)
        setBackgroundSize({ src: activeBackground, width: image.naturalWidth, height: image.naturalHeight });
    };
    const clearSize = () => { if (!cancelled) setBackgroundSize(null); };
    image.addEventListener("load", updateSize);
    image.addEventListener("error", clearSize);
    if (image.complete && image.naturalWidth > 0) updateSize();
    else if (!image.src) image.src = activeBackground;
    return () => { cancelled = true; image.removeEventListener("load", updateSize); image.removeEventListener("error", clearSize); };
  }, [activeBackground]);
  const getSlideContentRect = useCallback(() => {
    const currentPage = slidesRef.current[slideRef.current - 1];
    const measuredSize = backgroundSizeRef.current;
    const size = measuredSize?.src === currentPage?.image_url ? measuredSize : null;
    if (!size?.width || !size?.height) return { x: 0, y: 0, width: W, height: H };
    const scale = Math.min(W / size.width, H / size.height);
    const width = size.width * scale, height = size.height * scale;
    return { x: (W - width) / 2, y: (H - height) / 2, width, height };
  }, []);
  useEffect(() => { if (!deadline) return; const tick = () => setTimer(Math.max(0, Math.floor((new Date(deadline).getTime() - Date.now()) / 1000))); tick(); const id = setInterval(tick, 1000); return () => clearInterval(id); }, [deadline]);
  useEffect(() => { let active = true; api.get(`/classroom/sessions/${sessionId}`).then(({ data }) => { if (!active) return; if (["ended", "cancelled"].includes(String(data.status || "").toLowerCase())) { classFinalizedRef.current = true; setEnding(true); if (String(data.booking_status || "").toLowerCase() === "completed") { setShowReview(true); api.get(`/classroom/sessions/${sessionId}/notes`).then((r) => setNotesUrl(r.data.pdf_url)).catch(() => { }); } else { navigate(isTeacher ? "/dashboard/teacher" : "/dashboard/student"); } return; } setClassTitle(data.subject_name || "Class"); }).catch(() => { }); return () => { active = false; }; }, [sessionId, isTeacher, navigate]);
  useEffect(() => { if (!sessionId || !hasEntered) return; const state = { dexmyClassroom: true, sessionId }; window.history.pushState(state, "", window.location.href); const onPopState = () => { window.history.pushState(state, "", window.location.href); setNotice("Browser Back is disabled in the classroom. Use the class review to return to your dashboard."); }; window.addEventListener("popstate", onPopState); return () => window.removeEventListener("popstate", onPopState); }, [sessionId, hasEntered]);
  useEffect(() => {
    if (!hasEntered) return;
    const preventContextMenu = (event) => event.preventDefault();
    const preventSelectionAndKeys = (event) => {
      if (event.type === "selectstart") event.preventDefault();
      if (event.type !== "keydown") return;
      const key = event.key.toUpperCase();
      if (
        event.key === "F12" ||
        (event.ctrlKey && event.shiftKey && ["I", "J", "C"].includes(key)) ||
        (event.ctrlKey && key === "U")
      ) event.preventDefault();
    };
    document.addEventListener("contextmenu", preventContextMenu);
    document.addEventListener("selectstart", preventSelectionAndKeys);
    document.addEventListener("keydown", preventSelectionAndKeys);
    return () => {
      document.removeEventListener("contextmenu", preventContextMenu);
      document.removeEventListener("selectstart", preventSelectionAndKeys);
      document.removeEventListener("keydown", preventSelectionAndKeys);
    };
  }, [hasEntered]);
  // Refreshing or closing the tab must not end a class. The classroom WebSocket
  // disconnect/reconnect lifecycle pauses and resumes the session timer; only
  // the explicit End class action finalizes the session.

  useEffect(() => { const root = document.querySelector(".dexmy-classroom-shell"); const toolbar = root?.querySelector("main section > div:first-child"); if (!toolbar) return; toolbar.classList.add("classroom-toolbar"); let dragging = false, startX = 0, startY = 0, originX = 0, originY = 0; const onDown = (event) => { if (event.target.closest("button,input,label")) return; dragging = true; toolbar.classList.add("is-dragging"); startX = event.clientX; startY = event.clientY; const r = toolbar.getBoundingClientRect(); originX = r.left; originY = r.top; toolbar.setPointerCapture?.(event.pointerId); }; const onMove = (event) => { if (!dragging) return; const x = clamp(originX + event.clientX - startX, 8, window.innerWidth - toolbar.offsetWidth - 8); const y = clamp(originY + event.clientY - startY, 58, window.innerHeight - toolbar.offsetHeight - 8); toolbar.style.left = `${x}px`; toolbar.style.top = `${y}px`; }; const onUp = () => { dragging = false; toolbar.classList.remove("is-dragging"); }; toolbar.addEventListener("pointerdown", onDown); toolbar.addEventListener("pointermove", onMove); toolbar.addEventListener("pointerup", onUp); toolbar.addEventListener("pointercancel", onUp); return () => { toolbar.removeEventListener("pointerdown", onDown); toolbar.removeEventListener("pointermove", onMove); toolbar.removeEventListener("pointerup", onUp); toolbar.removeEventListener("pointercancel", onUp); }; }, []);
  const send = useCallback((payload) => { if (wsRef.current?.readyState !== WebSocket.OPEN) return false; try { wsRef.current.send(JSON.stringify(payload)); return true; } catch { return false; } }, []);
  const rememberChatMessage = (messageId) => {
    if (!messageId) return true;
    if (chatMessageIdsRef.current.has(messageId)) return false;
    chatMessageIdsRef.current.add(messageId);
    if (chatMessageIdsRef.current.size > 500) chatMessageIdsRef.current.delete(chatMessageIdsRef.current.values().next().value);
    return true;
  };
  const appendChatMessage = (msg) => {
    if (!rememberChatMessage(msg.message_id)) return;
    setChat((items) => [...items, {
      mine: msg.sender_id === String(user?.id || ""),
      text: msg.message_text || "",
      file_url: msg.file_url,
      file_name: msg.file_name,
    }]);
  };
  const publishChatMessage = (payload) => {
    const message = {
      ...payload,
      message_text: String(payload.message_text || "").slice(0, 4000),
      message_id: payload.message_id || newId(),
      sender_id: String(user?.id || ""),
    };
    rememberChatMessage(message.message_id);
    const participant = roomRef.current?.localParticipant;
    if (!participant || roomRef.current?.state !== "connected") {
      return send({ type: "chat", ...message });
    }
    const encodedMessage = encoder.encode(JSON.stringify({ type: "classroom_chat", payload: message }));
    if (encodedMessage.byteLength > 12 * 1024) return send({ type: "chat", ...message });
    const fallbackToWebSocket = () => {
      if (!send({ type: "chat", ...message })) setNotice("Chat could not be delivered. Please try again.");
    };
    try {
      participant.publishData(
        encodedMessage,
        { reliable: true, topic: CHAT_TOPIC },
      ).catch(fallbackToWebSocket);
    } catch {
      return send({ type: "chat", ...message });
    }
    return true;
  };
  const sendWhiteboardQueue = useCallback(() => {
    if (!whiteboardStateInitializedRef.current) return;
    if (whiteboardInFlightActionRef.current) return;
    const socket = wsRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    for (const [actionId, payload] of whiteboardQueueRef.current) {
      if (whiteboardSentOnSocketRef.current.has(actionId)) continue;
      const pageId = payload.page_id || payload.stroke?.page_id;
      if (pageId && pendingSlideIdsRef.current.has(pageId)) return;
      try {
        socket.send(JSON.stringify({ type: "whiteboard_event", payload }));
        whiteboardSentOnSocketRef.current.add(actionId);
        whiteboardInFlightActionRef.current = actionId;
        clearTimeout(whiteboardAckTimerRef.current);
        whiteboardAckTimerRef.current = setTimeout(() => {
          if (wsRef.current === socket && whiteboardInFlightActionRef.current === actionId) {
            socket.close();
          }
        }, 10000);
      } catch {
        return;
      }
      return;
    }
  }, []);
  const queueWhiteboardAction = useCallback((payload) => {
    const action = { ...payload, action_id: payload.action_id || newId() };
    whiteboardQueueRef.current.set(action.action_id, action);
    if (["stroke", "stroke_update"].includes(action.kind) && action.stroke?.id) {
      whiteboardActionEditVersionRef.current.set(action.action_id, {
        strokeId: action.stroke.id,
        generation: localStrokeEditGenerationRef.current.get(action.stroke.id) || 0,
      });
    }
    sendWhiteboardQueue();
    return action;
  }, [sendWhiteboardQueue]);
  const publishControl = useCallback((payload) => { const participant = roomRef.current?.localParticipant; if (!participant || roomRef.current?.state !== "connected") return false; participant.publishData(encoder.encode(JSON.stringify({ type: "classroom_control", payload })), { reliable: true, topic: CONTROL_TOPIC }).catch(() => { }); return true; }, []);
  // Committed board actions use the classroom WebSocket so each action is applied exactly once.
  const currentPageId = useCallback((n = slideRef.current) => slidesRef.current[n - 1]?.page_id || null, []);
  const strokesFor = useCallback((n = slideRef.current) => strokesByPageRef.current.get(currentPageId(n)) || [], [currentPageId]);
  const currentStrokes = useCallback(() => strokesFor(), [strokesFor]);
  const renderStroke = useCallback((s, record = false) => { const ctx = canvasRef.current?.getContext("2d"); if (!ctx || !s?.points?.length) return; const a = s.points[0], b = s.points[s.points.length - 1]; const content = getSlideContentRect(); ctx.save(); ctx.beginPath(); ctx.rect(content.x, content.y, content.width, content.height); ctx.clip(); ctx.translate(content.x, content.y); ctx.scale(content.width / W, content.height / H); ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.strokeStyle = s.tool === "eraser" ? "#fff" : s.color; ctx.fillStyle = s.color; ctx.lineWidth = s.tool === "highlighter" ? s.width * 5 : s.width; ctx.globalAlpha = s.tool === "highlighter" ? 0.24 : 1; if (["pen", "highlighter", "eraser"].includes(s.tool)) { ctx.beginPath(); s.points.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)); ctx.stroke(); } else if (s.tool === "line") { ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke(); } else if (s.tool === "arrow") { const angle = Math.atan2(b.y - a.y, b.x - a.x), head = 16 + s.width * 2; ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke(); ctx.beginPath(); ctx.moveTo(b.x, b.y); ctx.lineTo(b.x - head * Math.cos(angle - Math.PI / 6), b.y - head * Math.sin(angle - Math.PI / 6)); ctx.moveTo(b.x, b.y); ctx.lineTo(b.x - head * Math.cos(angle + Math.PI / 6), b.y - head * Math.sin(angle + Math.PI / 6)); ctx.stroke(); } else if (s.tool === "rect") ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y); else if (s.tool === "circle") { ctx.beginPath(); ctx.arc(a.x, a.y, Math.hypot(b.x - a.x, b.y - a.y), 0, Math.PI * 2); ctx.stroke(); } else if (s.tool === "text") { ctx.globalAlpha = 1; ctx.font = `${Math.max(18, s.width * 6)}px sans-serif`; ctx.fillText(s.text || "Text", a.x, a.y); } else if (s.tool === "sticky") { ctx.globalAlpha = 0.92; ctx.fillStyle = "#fff7a8"; ctx.fillRect(a.x, a.y, Math.max(160, b.x - a.x), Math.max(100, b.y - a.y)); ctx.globalAlpha = 1; ctx.fillStyle = "#111827"; ctx.font = "20px sans-serif"; String(s.text || "Note").split("\n").forEach((line, i) => ctx.fillText(line.slice(0, 45), a.x + 12, a.y + 28 + i * 24)); } ctx.restore(); if (record) { const list = currentStrokes(); if (!list.some((x) => x.id === s.id)) list.push(s); } }, [currentStrokes]);
  const redraw = useCallback(async () => { const canvas = canvasRef.current; if (!canvas) return; const pageAtStart = slideRef.current; const ctx = canvas.getContext("2d"); const bg = slidesRef.current[pageAtStart - 1]?.image_url; ctx.clearRect(0, 0, W, H); if (!bg) { ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, H); } if (pageAtStart !== slideRef.current) return; if (gridRef.current) { const content = getSlideContentRect(); ctx.save(); ctx.beginPath(); ctx.rect(content.x, content.y, content.width, content.height); ctx.clip(); ctx.translate(content.x, content.y); ctx.scale(content.width / W, content.height / H); ctx.strokeStyle = "#e5e7eb"; ctx.lineWidth = 1; for (let x = 0; x <= W; x += 40) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); } for (let y = 0; y <= H; y += 40) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); } ctx.restore(); } const pageStrokes = strokesByPageRef.current.get(currentPageId(pageAtStart)) || []; const activePageId = currentPageId(pageAtStart); const belongsToPage = (stroke) => stroke.page_id ? stroke.page_id === activePageId : Number(stroke.page_number) === pageAtStart; const activeLocalStroke = drawRef.current && (drawRef.current.page_id ? drawRef.current.page_id === activePageId : Number(drawRef.current.page_number || pageAtStart) === pageAtStart) ? drawRef.current : null; const liveIds = new Set(Array.from(liveRef.current.values()).filter(belongsToPage).map((s) => s.id)); if (activeLocalStroke) liveIds.add(activeLocalStroke.id); pageStrokes.forEach((s) => { if (!liveIds.has(s.id)) renderStroke(s); }); liveRef.current.forEach((s) => { if (belongsToPage(s)) renderStroke(s); }); if (activeLocalStroke) renderStroke(activeLocalStroke); }, [renderStroke, currentPageId]);
  useEffect(() => { redraw(); }, [slide, slides, grid, redraw, whiteboardCanvasEpoch]);
  useEffect(() => { redraw(); }, [backgroundSize, redraw]);
  // Screen-share teardown can race with LiveKit track cleanup and browser layout.
  // Repaint the existing in-memory page more than once; never clear board state or reload the page.
  const restoreWhiteboardAfterScreenShare = useCallback(() => {
    // Remount only the canvas surface after share teardown. Drawing state stays
    // in refs, so the redraw effect reconstructs the same page without stale pixels.
    setWhiteboardCanvasEpoch((epoch) => epoch + 1);
    const repaint = () => {
      const canvas = canvasRef.current;
      const context = canvas?.getContext("2d");
      if (!canvas || !context) return;
      context.setTransform(1, 0, 0, 1, 0, 0);
      void redraw();
    };
    requestAnimationFrame(() => requestAnimationFrame(repaint));
    window.setTimeout(repaint, 120);
    window.setTimeout(repaint, 350);
  }, [redraw]);
  useEffect(() => {
    const id = requestAnimationFrame(() => { redraw(); });
    return () => cancelAnimationFrame(id);
  }, [screen, redraw]);
  const captureCanvasImage = () => {
    try {
      return canvasRef.current?.toDataURL("image/png") || undefined;
    } catch {
      // Cross-origin PDF backgrounds can taint the canvas. In that case the
      // backend still compiles the original PDF page with canonical stroke JSON.
      return undefined;
    }
  };
  const saveSnapshot = useCallback((requestedPageNumber, requestedPageId) => {
    clearTimeout(snapshotTimerRef.current);
    snapshotTimerRef.current = setTimeout(() => {
      const pageNumber = Number(requestedPageNumber) || slideRef.current;
      const pageId = requestedPageId || currentPageId(pageNumber);
      send({
        type: "save_snapshot",
        page_number: pageNumber,
        canvas_json: { strokes: (strokesByPageRef.current.get(pageId) || []).map((stroke) => ({ ...stroke })) },
        image_base64: captureCanvasImage(),
        page_id: pageId,
      });
    }, 500);
  }, [send, currentPageId]);
  const saveSnapshotNow = useCallback((pageNumber) => {
    clearTimeout(snapshotTimerRef.current);
    const requestId = newId();
    let resolveAck;
    const acknowledgement = new Promise((resolve) => { resolveAck = resolve; });
    const timeout = setTimeout(() => {
      snapshotSavedWaitersRef.current.delete(requestId);
      resolveAck(false);
    }, 4000);
    snapshotSavedWaitersRef.current.set(requestId, (saved) => {
      clearTimeout(timeout);
      snapshotSavedWaitersRef.current.delete(requestId);
      resolveAck(saved);
    });
    const sent = send({
      type: "save_snapshot",
      request_id: requestId,
      page_number: pageNumber,
      canvas_json: { strokes: strokesFor(pageNumber).map((stroke) => ({ ...stroke })) },
      image_base64: captureCanvasImage(),
      page_id: currentPageId(pageNumber),
    });
    if (!sent) {
      clearTimeout(timeout);
      snapshotSavedWaitersRef.current.delete(requestId);
      resolveAck(false);
    }
    pendingSnapshotPromisesRef.current.push(acknowledgement);
    acknowledgement.then(() => {
      pendingSnapshotPromisesRef.current = pendingSnapshotPromisesRef.current.filter((item) => item !== acknowledgement);
    });
    return acknowledgement;
  }, [send, strokesFor, currentPageId]);
  // Send transient strokes directly over LiveKit to avoid WebSocket/database
  // traffic delaying the live preview. Final edits still commit over the WebSocket.
  const publishLive = useCallback((stroke, points, pageNumber, final = false, replace = false, pageId = null) => {
    const room = roomRef.current;
    const participant = room?.localParticipant;
    if (!participant || room.state !== "connected" || !stroke?.id || !Array.isArray(points) || !points.length) return;
    const packet = {
      type: "whiteboard_live",
      payload: {
        stroke: {
          id: stroke.id,
          tool: stroke.tool,
          color: stroke.color,
          width: stroke.width,
          text: stroke.text,
          points
        },
        page_number: pageNumber,
        page_id: pageId || currentPageId(pageNumber),
        final,
        replace,
        revision: stroke._whiteboard_revision || Date.now(),
        preview_revision: ++whiteboardPreviewRevisionRef.current,
        base_revision: Number(stroke._whiteboard_base_revision ?? stroke._whiteboard_revision) || 0,
        edit_generation: Number(localStrokeEditGenerationRef.current.get(stroke.id)) || 0,
        editor_id: String(user?.id || "")
      }
    };
    whiteboardTrace("preview-send", { transport: "livekit", replace, final, pageId: packet.payload.page_id, previewRevision: packet.payload.preview_revision, baseRevision: packet.payload.base_revision, stroke: whiteboardGeometry(stroke), packetPoints: points.length ? { first: points[0], last: points[points.length - 1], count: points.length } : null });
    const encoded = encoder.encode(JSON.stringify(packet));
    if (encoded.byteLength > 12 * 1024) {
      if (import.meta.env.VITE_WHITEBOARD_DEBUG === "1") console.debug("Skipped oversized whiteboard preview", encoded.byteLength);
      return;
    }
    participant.publishData(encoded, {
      reliable: true,
      topic: LIVE_TOPIC
    }).catch((error) => {
      if (import.meta.env.VITE_WHITEBOARD_DEBUG === "1") console.debug("Whiteboard preview publish failed", error);
    });
  }, [currentPageId, user?.id]);

  const queueLive = useCallback((stroke, points, final = false, replace = false) => {
    const pending = pendingLiveRef.current;
    const isShape = ["line", "arrow", "rect", "circle", "text"].includes(stroke.tool);
    if (pending?.id === stroke.id) {
      pending.points = replace ? [...points] : (isShape ? [points[0], points[points.length - 1]] : [...pending.points, ...points]);
      pending.stroke._whiteboard_revision = stroke._whiteboard_revision || Date.now();
      pending.stroke._whiteboard_base_revision = Number(stroke._whiteboard_base_revision ?? stroke._whiteboard_revision) || pending.stroke._whiteboard_base_revision || 0;
      pending.replace = replace;
      pending.final = final;
    } else {
      pendingLiveRef.current = {
        id: stroke.id,
        stroke: { id: stroke.id, tool: stroke.tool, color: stroke.color, width: stroke.width, text: stroke.text, _whiteboard_revision: stroke._whiteboard_revision || Date.now(), _whiteboard_base_revision: Number(stroke._whiteboard_base_revision ?? stroke._whiteboard_revision) || 0 },
        points: replace ? [...points] : (isShape ? [points[0], points[points.length - 1]] : [...points]),
        replace,
        page_number: Number(stroke.page_number) || slideRef.current,
        page_id: stroke.page_id || currentPageId(),
        final
      };
    }
  }, [currentPageId]);

  const flushLive = useCallback((force = false) => {
    const pending = pendingLiveRef.current;
    if (!pending || (!force && !pending.points.length)) return;
    const isReplacementPreview = !!pending.replace;
    const now = Date.now();
    const minimumShapePreviewIntervalMs = 1000 / 30;
    // Keep only the newest replacement geometry while waiting; queueLive
    // overwrites pending.points for replacement previews, so skipped frames do
    // not accumulate and cannot replay old drag positions later.
    if (!force && isReplacementPreview &&
        now - lastShapePreviewPublishedAtRef.current < minimumShapePreviewIntervalMs) return;
    const points = pending.points.splice(0, pending.replace ? pending.points.length : 32);
    if (!points.length) return;
    if (isReplacementPreview) lastShapePreviewPublishedAtRef.current = now;
    publishLive(pending.stroke, points, pending.page_number, pending.final && pending.points.length === 0, pending.replace, pending.page_id);
    if (!pending.points.length) pendingLiveRef.current = null;
  }, [publishLive]);

  useEffect(() => {
    let rafId;
    const tick = () => {
      flushLive(false);
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
      flushLive(true);
      clearTimeout(snapshotTimerRef.current);
    };
  }, [flushLive]);
  const point = (event, allowOutside = false) => { const r = canvasRef.current.getBoundingClientRect(); if (!r.width || !r.height) return null; const boardX = (event.clientX - r.left) * W / r.width; const boardY = (event.clientY - r.top) * H / r.height; const content = getSlideContentRect(); if (!allowOutside && (boardX < content.x || boardX > content.x + content.width || boardY < content.y || boardY > content.y + content.height)) return null; return { x: clamp((boardX - content.x) * W / content.width, 0, W), y: clamp((boardY - content.y) * H / content.height, 0, H) }; };
  const onPointerDown = (event) => {
    const pageId = currentPageId();
    if (!canAnnotate) return setNotice("The teacher has not enabled annotation for you.");
    const p = point(event);
    if (!p) return;
    if (tool === "text") {
      const hit = [...currentStrokes()].reverse().find((stroke) => stroke.tool === "text" && strokeHit(stroke, p));
      if (hit) {
        setTextDraft(hit.text || "");
        setTextModal({ x: hit.points[0].x, y: hit.points[0].y, strokeId: hit.id, page_number: slideRef.current, page_id: pageId });
      } else {
        setTextDraft("");
        setTextModal({ x: p.x, y: p.y, strokeId: null, page_number: slideRef.current, page_id: pageId });
      }
      redraw();
      return;
    }
    if (tool === "eraser") {
      const list = currentStrokes();
      const hit = [...list].reverse().find((stroke) => strokeHit(stroke, p));
      if (!hit) return;
      const index = list.findIndex((stroke) => stroke.id === hit.id);
      const action = queueWhiteboardAction({ kind: "stroke_delete", stroke_id: hit.id, page_number: slideRef.current, page_id: pageId });
      recordUndoEntry({ kind: "delete", strokes: [{ stroke: { ...hit }, index }], page_number: slideRef.current, page_id: pageId, action_id: action.action_id });
      strokesByPageRef.current.set(pageId, list.filter((stroke) => stroke.id !== hit.id));
      liveRef.current.delete(hit.id);
      committedRef.current.delete(hit.id);
      deletedStrokeIdsRef.current.add(hit.id);
      redraw();
      setThumbnailVersion((version) => version + 1);
      saveSnapshot();
      return;
    }
    if (!DRAW_TOOLS.has(tool)) return;
    const ctx = canvasRef.current?.getContext("2d");
    drawBaseRef.current = ctx?.getImageData(0, 0, W, H) || null;
    drawRef.current = { id: newId(), tool, color, width, points: [p], page_number: slideRef.current, page_id: pageId };
    canvasRef.current.setPointerCapture(event.pointerId);
    if (["pen", "highlighter", "eraser"].includes(tool)) queueLive(drawRef.current, [p]);
  };
  const onPointerMove = (event) => { const d = drawRef.current; if (!d) return; const nextPoint = point(event, true); if (!nextPoint) return; d.points.push(nextPoint); if (["pen", "highlighter", "eraser"].includes(d.tool)) { const n = d.points.length; renderStroke({ ...d, points: [d.points[n - 2], d.points[n - 1]] }); queueLive(d, [d.points[n - 1]]); } else { const ctx = canvasRef.current?.getContext("2d"); if (ctx && drawBaseRef.current) ctx.putImageData(drawBaseRef.current, 0, 0); renderStroke(d); queueLive(d, [d.points[0], d.points[d.points.length - 1]]); } };
  const onPointerUp = (event) => {
    canvasRef.current?.releasePointerCapture?.(event.pointerId);
    const stroke = drawRef.current;
    drawRef.current = null;
    if (!stroke) return;
    const pageNumber = Number(stroke.page_number) || slideRef.current;
    const pageId = stroke.page_id || currentPageId(pageNumber);
    if (!["pen", "highlighter", "eraser"].includes(stroke.tool)) {
      if (drawBaseRef.current) canvasRef.current?.getContext("2d")?.putImageData(drawBaseRef.current, 0, 0);
      queueLive(stroke, stroke.points, true);
      flushLive(true);
    } else {
      queueLive(stroke, [], true);
      flushLive(true);
    }
    const pageStrokes = strokesByPageRef.current.get(pageId) || [];
    if (!pageStrokes.some((item) => item.id === stroke.id)) pageStrokes.push(stroke);
    strokesByPageRef.current.set(pageId, pageStrokes);
    if (pageId === currentPageId()) renderStroke(stroke);
    else redraw();
    drawBaseRef.current = null;
    const action = queueWhiteboardAction({ kind: "stroke", stroke, page_number: pageNumber, page_id: pageId });
    recordUndoEntry({ kind: "create", stroke: { ...stroke }, page_number: pageNumber, page_id: pageId, action_id: action.action_id });
    setThumbnailVersion((version) => version + 1);
    saveSnapshot(pageNumber, pageId);
  };
  const saveTextModal = () => {
    if (!textModal) return;
    const text = textDraft.trim();
    if (!text) {
      setTextModal(null);
      setTextDraft("");
      redraw();
      return;
    }
    const pageNumber = Number(textModal.page_number) || slideRef.current;
    const pageId = textModal.page_id || currentPageId(pageNumber);
    const list = strokesByPageRef.current.get(pageId) || [];
    let stroke;
    let created = false;
    if (textModal.strokeId) {
      const index = list.findIndex((item) => item.id === textModal.strokeId);
      if (index >= 0) {
        stroke = { ...list[index], text, page_number: pageNumber, page_id: pageId };
        list[index] = stroke;
      }
    }
    if (!stroke) {
      created = true;
      stroke = { id: newId(), tool: "text", color, width, text, points: [{ x: textModal.x, y: textModal.y }], page_number: pageNumber, page_id: pageId };
      list.push(stroke);
    } else if (textModal.strokeId) {
      const generation = Math.max(Number(localStrokeEditGenerationRef.current.get(stroke.id)) || 0, Number(stroke._whiteboard_edit_generation) || 0) + 1;
      localStrokeEditGenerationRef.current.set(stroke.id, generation);
      stroke = { ...stroke, _whiteboard_base_revision: Number(stroke._whiteboard_revision) || 0, _whiteboard_edit_generation: generation, _whiteboard_editor_id: String(user?.id || "") };
      const index = list.findIndex((item) => item.id === stroke.id);
      if (index >= 0) list[index] = stroke;
    }
    strokesByPageRef.current.set(pageId, list);
    queueLive(stroke, stroke.points, true, true);
    flushLive(true);
    const action = queueWhiteboardAction({ kind: created ? "stroke" : "stroke_update", stroke, page_number: pageNumber, page_id: pageId });
    if (created) recordUndoEntry({ kind: "create", stroke: { ...stroke }, page_number: pageNumber, page_id: pageId, action_id: action.action_id });
    setTextModal(null);
    setTextDraft("");
    setThumbnailVersion((version) => version + 1);
    redraw();
    saveSnapshot(pageNumber, pageId);
  };
  const setLocalPages = (pages, preferredPageId, fallbackPageNumber = 1) => {
    const next = normalizePages(pages);
    const activeIndex = next.findIndex((item) => item.page_id === preferredPageId);
    const nextSlide = activeIndex >= 0 ? activeIndex + 1 : clamp(fallbackPageNumber, 1, next.length);
    slidesRef.current = next;
    slideRef.current = nextSlide;
    setSlides(next);
    setSlide(nextSlide);
    strokesByPageRef.current = new Map(next.map((item) => [item.page_id, strokesByPageRef.current.get(item.page_id) || []]));
    setThumbnailVersion((version) => version + 1);
    setTimeout(redraw, 0);
    return { pages: next, slide: nextSlide };
  };
  const enqueueSlidePersistence = (operation) => {
    const queued = slidePersistenceQueueRef.current.catch(() => {}).then(operation);
    slidePersistenceQueueRef.current = queued.catch(() => {});
  };
  const retrySlideRequestOnce = async (request) => {
    try {
      return await request();
    } catch (error) {
      if (error.response && error.response.status < 500) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
      return request();
    }
  };
  const changeSlide = (target) => { if (!canManageWhiteboard || drawRef.current) return; const current = slideRef.current; const next = clamp(target, 1, slidesRef.current.length); if (next === current) return; saveSnapshotNow(current); slideControlActiveRef.current = true; slideRef.current = next; setSlide(next); strokesByPageRef.current.set(currentPageId(next), strokesByPageRef.current.get(currentPageId(next)) || []); publishControl({ kind: "page", page_number: next, page_id: currentPageId(next) }); };
  const addSlide = () => {
    if (!canManageWhiteboard || drawRef.current) return;
    const current = slideRef.current;
    const beforePages = slidesRef.current;
    const activePageId = beforePages[current - 1]?.page_id;
    const insertAt = current;
    const clientPageId = newId();
    const optimisticPage = { page_id: clientPageId, page_number: insertAt + 1, page_type: "whiteboard", image_url: null };
    const optimisticPages = normalizePages([...beforePages.slice(0, insertAt), optimisticPage, ...beforePages.slice(insertAt)]);
    strokesByPageRef.current = new Map(optimisticPages.map((item) => [item.page_id, strokesByPageRef.current.get(item.page_id) || []]));
    strokesByPageRef.current.set(clientPageId, []);
    pendingSlideIdsRef.current.add(clientPageId);
    confirmedPageIdsRef.current.delete(clientPageId);
    slidesRef.current = optimisticPages;
    slideRef.current = insertAt + 1;
    setSlides(optimisticPages);
    setSlide(insertAt + 1);
    slideControlActiveRef.current = true;
    setThumbnailVersion((version) => version + 1);
    publishControl({ kind: "slide_added", page: optimisticPage, insert_at: insertAt, page_number: insertAt + 1 });
    setNotice("Slide added.");

    enqueueSlidePersistence(async () => {
      try {
        const { data } = await retrySlideRequestOnce(() => api.post(
          `/classroom/sessions/${sessionId}/whiteboard-pages?after_page_id=${encodeURIComponent(activePageId || "")}&page_id=${encodeURIComponent(clientPageId)}`
        ));
        if (data?.page_id !== clientPageId) throw new Error("The server did not confirm the new slide.");
        pendingSlideIdsRef.current.delete(clientPageId);
        confirmedPageIdsRef.current.add(clientPageId);
        sendWhiteboardQueue();
        send({ type: "save_snapshot", page_number: data.page_number || insertAt + 1, canvas_json: { strokes: [] }, page_id: clientPageId });
      } catch (error) {
        pendingSlideIdsRef.current.delete(clientPageId);
        confirmedPageIdsRef.current.delete(clientPageId);
        const currentPages = slidesRef.current;
        const currentPageIdBeforeRollback = currentPageId();
        const nextPages = currentPages.filter((item) => item.page_id !== clientPageId);
        strokesByPageRef.current.delete(clientPageId);
        undoHistoryRef.current = undoHistoryRef.current.filter((entry) => entry.page_id !== clientPageId);
        const updated = setLocalPages(nextPages, currentPageIdBeforeRollback === clientPageId ? activePageId : currentPageIdBeforeRollback, current);
        publishControl({ kind: "slides", pages: updated.pages, page_number: updated.slide, page_id: currentPageId(updated.slide), confirmed_page_ids: Array.from(confirmedPageIdsRef.current) });
        sendWhiteboardQueue();
        setNotice(error.response?.data?.detail || error.message || "Could not add slide.");
      }
    });
  };

  const deleteSlide = (page) => {
    if (!canManageWhiteboard || slidesRef.current.length <= 1 || drawRef.current) return;
    const beforePages = slidesRef.current;
    const targetIndex = beforePages.findIndex((item) => item.page_id === page.page_id);
    if (targetIndex < 0) return;
    deletedPageIdsRef.current.add(page.page_id);
    const previousPageId = beforePages[targetIndex - 1]?.page_id;
    const nextPageId = beforePages[targetIndex + 1]?.page_id;
    const activePage = beforePages[slideRef.current - 1];
    const pageStrokes = strokesByPageRef.current.get(page.page_id) || [];
    const removedLiveStrokes = Array.from(liveRef.current.entries()).filter(([, stroke]) =>
      stroke.page_id === page.page_id || (!stroke.page_id && Number(stroke.page_number) === targetIndex + 1)
    );
    const removedPendingLive = pendingLiveRef.current &&
      (pendingLiveRef.current.page_id === page.page_id || (!pendingLiveRef.current.page_id && Number(pendingLiveRef.current.page_number) === targetIndex + 1))
      ? { ...pendingLiveRef.current }
      : null;
    const optimisticPages = beforePages.filter((item) => item.page_id !== page.page_id);
    const optimisticSlide = slideRef.current > optimisticPages.length ? optimisticPages.length : (targetIndex + 1 < slideRef.current ? slideRef.current - 1 : slideRef.current);
    const optimisticActivePageId = optimisticPages[optimisticSlide - 1]?.page_id;
    const optimistic = setLocalPages(optimisticPages, optimisticActivePageId, optimisticSlide);
    removedLiveStrokes.forEach(([strokeId]) => liveRef.current.delete(strokeId));
    if (removedPendingLive) pendingLiveRef.current = null;
    slideControlActiveRef.current = true;
    publishControl({ kind: "slide_deleted", page_id: page.page_id, deleted_index: targetIndex, page_number: optimistic.slide, active_page_id: optimisticActivePageId || null });
    setNotice("Slide deleted.");

    enqueueSlidePersistence(async () => {
      try {
        const query = activePage?.page_id ? `?active_page_id=${encodeURIComponent(activePage.page_id)}` : "";
        const { data } = await retrySlideRequestOnce(() => api.delete(`/classroom/sessions/${sessionId}/whiteboard-pages/${page.page_id}${query}`));
        if (data?.deleted_page_id !== page.page_id) throw new Error("The server did not confirm the deleted slide.");
        undoHistoryRef.current = undoHistoryRef.current.filter((entry) => entry.page_id !== page.page_id);
        confirmedPageIdsRef.current.delete(page.page_id);
      } catch (error) {
        deletedPageIdsRef.current.delete(page.page_id);
        const currentPages = slidesRef.current;
        const selectedPageId = currentPageId();
        if (!currentPages.some((item) => item.page_id === page.page_id)) {
          let insertionIndex = currentPages.findIndex((item) => item.page_id === nextPageId);
          if (insertionIndex < 0) {
            const previousIndex = currentPages.findIndex((item) => item.page_id === previousPageId);
            insertionIndex = previousIndex >= 0 ? previousIndex + 1 : Math.min(targetIndex, currentPages.length);
          }
          const restoredPages = [...currentPages.slice(0, insertionIndex), page, ...currentPages.slice(insertionIndex)];
          strokesByPageRef.current.set(page.page_id, pageStrokes);
          const fallbackId = selectedPageId || page.page_id;
          const updated = setLocalPages(restoredPages, fallbackId, targetIndex + 1);
          confirmedPageIdsRef.current.add(page.page_id);
          publishControl({ kind: "slides", pages: updated.pages, page_number: updated.slide, page_id: currentPageId(updated.slide), confirmed_page_ids: Array.from(confirmedPageIdsRef.current) });
        }
        removedLiveStrokes.forEach(([strokeId, stroke]) => liveRef.current.set(strokeId, stroke));
        if (removedPendingLive) pendingLiveRef.current = removedPendingLive;
        setNotice(error.response?.data?.detail || "Could not delete slide.");
      }
    });
  };
  const undo = () => {
    if (!canAnnotate) return;
    const history = undoHistoryRef.current;
    const pageId = currentPageId();
    let historyIndex = history.length - 1;
    while (historyIndex >= 0 && history[historyIndex].page_id !== pageId) historyIndex -= 1;
    if (historyIndex < 0) return;
    const [entry] = history.splice(historyIndex, 1);
    const list = strokesByPageRef.current.get(pageId) || [];
    if (entry.kind === "create") {
      const strokeIndex = list.findIndex((stroke) => stroke.id === entry.stroke.id);
      if (strokeIndex >= 0) list.splice(strokeIndex, 1);
      if (pendingLiveRef.current?.id === entry.stroke.id) pendingLiveRef.current = null;
      if (drawRef.current?.id === entry.stroke.id) { drawRef.current = null; drawBaseRef.current = null; }
      liveRef.current.delete(entry.stroke.id);
      committedRef.current.delete(entry.stroke.id);
      deletedStrokeIdsRef.current.add(entry.stroke.id);
      // Broadcast the visual undo over LiveKit immediately. The reliable
      // WebSocket action below remains the source of truth for persistence,
      // but waiting for its database ACK made the student see Undo several
      // seconds after the teacher.
      publishControl({
        kind: "whiteboard_undo",
        stroke_id: entry.stroke.id,
        page_number: entry.page_number,
        page_id: pageId,
        undo_entry_id: entry.id,
      });
      queueWhiteboardAction({
        kind: "stroke_delete",
        stroke_id: entry.stroke.id,
        page_number: entry.page_number,
        page_id: pageId,
        undo_entry_id: entry.id,
      });
    } else {
      entry.strokes.forEach(({ stroke, index }) => {
        deletedStrokeIdsRef.current.delete(stroke.id);
        if (!list.some((item) => item.id === stroke.id)) list.splice(Math.max(0, Math.min(index, list.length)), 0, stroke);
        queueWhiteboardAction({
          kind: "stroke_restore",
          stroke,
          stroke_index: index,
          page_number: entry.page_number,
          page_id: pageId,
          undo_entry_id: entry.id,
        });
      });
    }
    strokesByPageRef.current.set(pageId, list);
    redraw();
    setThumbnailVersion((version) => version + 1);
    saveSnapshot();
  };
  const clearBoard = () => {
    if (!canManageWhiteboard) return;
    const pageId = currentPageId(), pageNumber = slideRef.current;
    const activeDraw = drawRef.current && (drawRef.current.page_id === pageId || Number(drawRef.current.page_number) === pageNumber) ? drawRef.current : null;
    const removed = [
      ...(strokesByPageRef.current.get(pageId) || []),
      ...Array.from(liveRef.current.values()).filter((stroke) => stroke.page_id === pageId || Number(stroke.page_number) === pageNumber),
      ...(activeDraw ? [activeDraw] : []),
    ].filter((stroke, index, list) => stroke?.id && list.findIndex((item) => item.id === stroke.id) === index);
    const action = queueWhiteboardAction({
      kind: "clear",
      page_number: pageNumber,
      page_id: pageId,
      stroke_ids: removed.map((stroke) => stroke.id),
    });
    recordUndoEntry({
      kind: "delete",
      strokes: removed.map((stroke) => ({ stroke: { ...stroke }, index: (strokesByPageRef.current.get(pageId) || []).findIndex((item) => item.id === stroke.id) })),
      page_number: pageNumber,
      page_id: pageId,
      action_id: action.action_id,
    });
    const ids = new Set(removed.map((stroke) => stroke.id));
    if (activeDraw) { drawRef.current = null; drawBaseRef.current = null; }
    if (pendingLiveRef.current && (pendingLiveRef.current.page_id === pageId || Number(pendingLiveRef.current.page_number) === pageNumber)) pendingLiveRef.current = null;
    clearTimeout(reliableStrokeTimerRef.current);
    ids.forEach((id) => { deletedStrokeIdsRef.current.add(id); liveRef.current.delete(id); committedRef.current.delete(id); });
    strokesByPageRef.current.set(pageId, []);
    redraw();
    setThumbnailVersion((version) => version + 1);
    saveSnapshot();
  };
  const uploadChatFile = async (file) => {
    if (!file) return;
    if (file.size > 20 * 1024 * 1024) return setNotice("Chat files are limited to 20 MB.");
    const uploadId = newId();
    setChatUpload({ id: uploadId, name: file.name, progress: 0, isImage: file.type.startsWith("image/") });
    try {
      const form = new FormData(); form.append("file", file);
      const { data } = await api.post(`/classroom/sessions/${sessionId}/chat-file`, form, {
        onUploadProgress: (event) => {
          if (!event.total) return;
          const progress = Math.round((event.loaded / event.total) * 100);
          setChatUpload((current) => current?.id === uploadId ? { ...current, progress } : current);
        },
      });
      const chatMessage = { message_id: newId(), file_url: data.file_url, file_name: data.file_name, message_text: "" };
      if (!publishChatMessage(chatMessage)) throw new Error("Chat is reconnecting. Please try again in a moment.");
      setChat((items) => [...items, { mine: true, file_url: data.file_url, file_name: data.file_name }]);
    } catch (error) {
      setNotice(error.response?.data?.detail || "Upload failed.");
    } finally {
      setChatUpload((current) => current?.id === uploadId ? null : current);
    }
  };
  const isChatImage = (fileName = "") => /\.(apng|avif|gif|jpe?g|png|webp|bmp|svg)$/i.test(fileName.split("?")[0]);
  const media = async (kind) => { const participant = roomRef.current?.localParticipant; if (!participant || mediaBusyRef.current) return; if (kind === "screen") { const currentShare = participant.getTrackPublication?.(Track.Source.ScreenShare); const isStartingShare = !(currentShare?.track && !currentShare.isMuted); if (isStartingShare && !pipWindowRef.current) { pipPreparingForShareRef.current = true; void openClassroomPictureInPicture(); } } if (kind === "mic" && !isTeacher && !permissions.mic) return setNotice("Microphone permission is disabled."); if (kind === "camera" && !isTeacher && !permissions.camera) return setNotice("Camera permission is disabled."); mediaBusyRef.current = true; try { if (kind === "mic") { const publication = participant.getTrackPublication?.(Track.Source.Microphone); const next = !(publication?.track && !publication.isMuted); await participant.setMicrophoneEnabled(next, selectedMicrophoneId ? { deviceId: selectedMicrophoneId } : undefined); micStateRef.current = next; setMic(next); } else if (kind === "camera") { const publication = participant.getTrackPublication?.(Track.Source.Camera); const next = !(publication?.track && !publication.isMuted); await participant.setCameraEnabled(next, selectedCameraId ? { deviceId: selectedCameraId } : undefined); cameraStateRef.current = next; setCamera(next); } else if (kind === "screen") { const publication = participant.getTrackPublication?.(Track.Source.ScreenShare); const next = !(publication?.track && !publication.isMuted); await participant.setScreenShareEnabled(next, { contentHint: "detail", selfBrowserSurface: "exclude" }); setScreen(next); screenStateRef.current = next; pipPreparingForShareRef.current = false; if (!next && pipWindowRef.current && !pipWindowRef.current.closed) pipWindowRef.current.close(); } } catch (error) { if (kind === "screen") { pipPreparingForShareRef.current = false; if (pipWindowRef.current && !pipWindowRef.current.closed && !screenStateRef.current) pipWindowRef.current.close(); } if (error?.name === "NotAllowedError" || error?.name === "PermissionDeniedError") setNotice("Camera/microphone access was blocked. Please allow the device permission in your browser and try again."); else setNotice(error?.message || "Could not change media."); } finally { mediaBusyRef.current = false; } };
  const media = async (kind) => { const participant = roomRef.current?.localParticipant; if (!participant || mediaBusyRef.current) return; if (kind === "screen") { const currentShare = participant.getTrackPublication?.(Track.Source.ScreenShare); const isStartingShare = !(currentShare?.track && !currentShare.isMuted); if (isStartingShare && !pipWindowRef.current) { pipPreparingForShareRef.current = true; void openClassroomPictureInPicture(); } } if (kind === "mic" && !isTeacher && !permissions.mic) return setNotice("Microphone permission is disabled."); if (kind === "camera" && !isTeacher && !permissions.camera) return setNotice("Camera permission is disabled."); mediaBusyRef.current = true; try { if (kind === "mic") { const publication = participant.getTrackPublication?.(Track.Source.Microphone); const next = !(publication?.track && !publication.isMuted); await participant.setMicrophoneEnabled(next, selectedMicrophoneId ? { deviceId: selectedMicrophoneId } : undefined); micStateRef.current = next; setMic(next); } else if (kind === "camera") { const publication = participant.getTrackPublication?.(Track.Source.Camera); const next = !(publication?.track && !publication.isMuted); await participant.setCameraEnabled(next, selectedCameraId ? { deviceId: selectedCameraId } : undefined); cameraStateRef.current = next; setCamera(next); } else if (kind === "screen") { const publication = participant.getTrackPublication?.(Track.Source.ScreenShare); const next = !(publication?.track && !publication.isMuted); await participant.setScreenShareEnabled(next, { contentHint: "detail", selfBrowserSurface: "exclude" }); setScreen(next); screenStateRef.current = next; pipPreparingForShareRef.current = false; pipVisibilityHandlerRef.current?.(); if (!next && pipWindowRef.current && !pipWindowRef.current.closed) pipWindowRef.current.close(); } } catch (error) { if (kind === "screen") { pipPreparingForShareRef.current = false; if (pipWindowRef.current && !pipWindowRef.current.closed && !screenStateRef.current) pipWindowRef.current.close(); } if (error?.name === "NotAllowedError" || error?.name === "PermissionDeniedError") setNotice("Camera/microphone access was blocked. Please allow the device permission in your browser and try again."); else setNotice(error?.message || "Could not change media."); } finally { mediaBusyRef.current = false; } };
  useEffect(() => {
    if (!hasEntered || !sessionId || !user || !wsUrl) return;
    disposedRef.current = false;
    let reconnectTimer;
    let socket = null;

    const connectWebSocket = async () => {
      if (disposedRef.current) return;
      let nextSocket;
      try {
        const { data } = await api.post(`/classroom/sessions/${sessionId}/websocket-token`);
        if (disposedRef.current) return;
        if (!data?.websocket_token) throw new Error("The server did not issue a classroom connection token.");
        const authenticatedUrl = new URL(wsUrl);
        authenticatedUrl.searchParams.set("token", data.websocket_token);
        nextSocket = new WebSocket(authenticatedUrl.toString());
      } catch (error) {
        if (disposedRef.current) return;
        setNotice(error.response?.data?.detail || error.message || "Could not authorize the classroom connection.");
        if (!error.response || error.response.status >= 500) {
          reconnectTimer = setTimeout(connectWebSocket, 2500);
        }
        return;
      }
      socket = nextSocket;
      wsRef.current = nextSocket;

      nextSocket.onopen = () => {
        clearTimeout(whiteboardAckTimerRef.current);
        whiteboardAckTimerRef.current = null;
        whiteboardInFlightActionRef.current = null;
        whiteboardSentOnSocketRef.current.clear();
        sendWhiteboardQueue();
      };

      nextSocket.onmessage = (event) => {
        const msg = JSON.parse(event.data);
        if (msg.type === "heartbeat") return;
        if (msg.type === "snapshot_saved") {
          const resolve = msg.request_id ? snapshotSavedWaitersRef.current.get(msg.request_id) : null;
          if (resolve) resolve(true);
          return;
        }
        if (msg.type === "whiteboard_event_ack") {
          const actionId = msg.action_id;
          const actionEdit = actionId ? whiteboardActionEditVersionRef.current.get(actionId) : null;
          const canonical = msg.payload;
          // An acknowledgement can arrive after the teacher has already undone this stroke.
          // Never let that late ACK reinsert an ID locally tombstoned by Undo/Clear.
          if (canonical?.stroke?.id && !deletedStrokeIdsRef.current.has(canonical.stroke.id) && ["stroke", "stroke_update"].includes(canonical.kind)) {
            const pageNumber = Number(canonical.page_number) || 1;
            const pageId = canonical.page_id || currentPageId(pageNumber);
            const incoming = { ...canonical.stroke };
            const revision = Number(incoming._whiteboard_revision) || 0;
            if (revision > 0) incoming._whiteboard_base_revision = revision;
            const list = strokesByPageRef.current.get(pageId) || [];
            const index = list.findIndex((stroke) => stroke.id === incoming.id);
            const canonicalIndex = Number(canonical.stroke_index);
            const existingRevision = Number(index >= 0 ? list[index]._whiteboard_revision : 0) || 0;
            const hasNewerLocalEdit = index >= 0 && actionEdit?.strokeId === incoming.id &&
              (localStrokeEditGenerationRef.current.get(incoming.id) || 0) > actionEdit.generation;
            whiteboardTrace("ws-ack-received", { actionId, kind: canonical.kind, pageId, incoming: whiteboardGeometry(incoming), current: index >= 0 ? whiteboardGeometry(list[index]) : null, incomingRevision: revision, existingRevision, hasNewerLocalEdit, decision: index < 0 ? "insert" : hasNewerLocalEdit ? "keep-newer-local-geometry" : (!revision || revision > existingRevision) ? "apply-ack-geometry" : revision === existingRevision ? "keep-same-revision-geometry" : "keep-current-geometry" });
            if (index < 0) {
              const insertIndex = Math.max(0, Math.min(Number.isInteger(canonicalIndex) ? canonicalIndex : list.length, list.length));
              list.splice(insertIndex, 0, incoming);
              strokesByPageRef.current.set(pageId, list);
              committedRef.current.add(incoming.id);
              liveRef.current.delete(incoming.id);
              if (pageId === currentPageId()) redraw();
              setThumbnailVersion((version) => version + 1);
            } else if (hasNewerLocalEdit) {
              // Keep the newer optimistic geometry; only advance its committed base.
              // Replacing points here makes a shape jump back until the next ack arrives.
              list[index] = {
                ...list[index],
                ...(revision > 0 ? { _whiteboard_revision: Math.max(existingRevision, revision) } : {}),
                _whiteboard_base_revision: Math.max(
                  Number(list[index]._whiteboard_base_revision) || 0,
                  revision,
                ),
              };
              if (canonical.kind === "stroke" && Number.isInteger(canonicalIndex)) {
                const currentIndex = list.findIndex((stroke) => stroke.id === incoming.id);
                if (currentIndex >= 0) {
                  const [committedStroke] = list.splice(currentIndex, 1);
                  list.splice(Math.max(0, Math.min(canonicalIndex, list.length)), 0, committedStroke);
                }
              }
              strokesByPageRef.current.set(pageId, list);
            } else if (!revision || revision > existingRevision) {
              list[index] = incoming;
              if (canonical.kind === "stroke" && Number.isInteger(canonicalIndex)) {
                const currentIndex = list.findIndex((stroke) => stroke.id === incoming.id);
                if (currentIndex >= 0) {
                  const [committedStroke] = list.splice(currentIndex, 1);
                  list.splice(Math.max(0, Math.min(canonicalIndex, list.length)), 0, committedStroke);
                }
              }
              strokesByPageRef.current.set(pageId, list);
              committedRef.current.add(incoming.id);
              liveRef.current.delete(incoming.id);
              if (pageId === currentPageId()) redraw();
              setThumbnailVersion((version) => version + 1);
            } else if (revision > 0 && revision === existingRevision) {
              // Same revision means the geometry is already current locally.
              // Refresh only the revision metadata so a late ack cannot snap
              // an object back while the next drag is already in progress.
              list[index] = {
                ...list[index],
                _whiteboard_revision: revision,
                _whiteboard_base_revision: Math.max(
                  Number(list[index]._whiteboard_base_revision) || 0,
                  revision,
                ),
              };
              if (canonical.kind === "stroke" && Number.isInteger(canonicalIndex)) {
                const currentIndex = list.findIndex((stroke) => stroke.id === incoming.id);
                if (currentIndex >= 0) {
                  const [committedStroke] = list.splice(currentIndex, 1);
                  list.splice(Math.max(0, Math.min(canonicalIndex, list.length)), 0, committedStroke);
                }
              }
              strokesByPageRef.current.set(pageId, list);
            }
          }
          if (actionId) {
            whiteboardQueueRef.current.delete(actionId);
            whiteboardSentOnSocketRef.current.delete(actionId);
            whiteboardActionEditVersionRef.current.delete(actionId);
            clearTimeout(whiteboardAckTimerRef.current);
            whiteboardAckTimerRef.current = null;
            if (whiteboardInFlightActionRef.current === actionId) {
              whiteboardInFlightActionRef.current = null;
            }
            sendWhiteboardQueue();
          }
          return;
        }
        if (msg.type === "waiting_for_teacher") setStatus("Waiting for teacher…");
        if (msg.type === "admitted" || msg.type === "class_started") {
          setStatus("Live");
          if (msg.deadline) setDeadline(msg.deadline);
          if (msg.student_id) setStudentId(msg.student_id);
        }
        if (msg.type === "timer_state") {
          setTimer(Math.max(0, Number(msg.remaining_seconds) || 0));
          setTimerRunning(Boolean(msg.running));
          setExtensionUsed(Boolean(msg.extension_used));
          setDeadline(msg.running && msg.deadline ? msg.deadline : null);
        }
        if (msg.type === "student_no_show_prompt" && isTeacher) setShowNoShowPrompt(true);
        if (msg.type === "no_show_prompt_dismissed") setShowNoShowPrompt(false);
        if (msg.type === "no_show_decision_failed") {
          setShowNoShowPrompt(true);
          setNotice("Could not record the no-show. Please retry or choose No to continue.");
        }
        if (msg.type === "student_joined") {
          setStudentId(msg.user_id);
          setPeerName(msg.name || "Student");
        }
        if (msg.type === "participant_info") setPeerName(msg.name || "Participant");
        if (msg.type === "chat") appendChatMessage(msg);
        if (msg.type === "permissions_state") {
          const nextPermissions = msg.permissions || {};
          setPermissions((p) => ({ ...p, ...nextPermissions, screen_share: true }));
          setScreenShareReady(true);
        }
        if (msg.type === "permission_sync_failed") {
          if (msg.permission !== "screen_share") setNotice(`Could not apply the ${msg.permission || "classroom"} permission. Please try again.`);
        }
        if (msg.type === "permission_denied") {
          setNotice(msg.reason || `Permission request rejected${msg.permission ? `: ${msg.permission}` : ""}.`);
        }
        if (msg.type === "permission_update") {
          setPermissions((p) => ({ ...p, [msg.permission]: msg.granted }));
          if (msg.permission === "screen_share") {
            setScreenShareReady(true);
            setPermissions((p) => ({ ...p, screen_share: true }));
          }
          const permissionLabel = msg.permission === "screen_share" ? "Screen sharing" : msg.permission === "annotate" ? "Whiteboard annotation" : msg.permission === "mic" ? "Microphone" : "Camera";
          setNotice(msg.permission === "screen_share" && msg.pending
            ? "Screen sharing is approved and is being enabled…"
            : `${permissionLabel} ${msg.granted ? "enabled" : "disabled"}.`);
          if (!isTeacher && !msg.granted && msg.permission === "mic") {
            micStateRef.current = false;
            roomRef.current?.localParticipant.setMicrophoneEnabled(false).then(() => setMic(false)).catch(() => { });
          }
          if (!isTeacher && !msg.granted && msg.permission === "camera") {
            cameraStateRef.current = false;
            roomRef.current?.localParticipant.setCameraEnabled(false).then(() => setCamera(false)).catch(() => { });
          }
        }
        if (msg.type === "whiteboard_page_added") {
          const p = msg.page || {};
          if (p.page_id && deletedPageIdsRef.current.has(p.page_id)) return;
          if (p.page_id) {
            pendingSlideIdsRef.current.delete(p.page_id);
            confirmedPageIdsRef.current.add(p.page_id);
            sendWhiteboardQueue();
          }
          if (p.page_id && !slidesRef.current.some((item) => item.page_id === p.page_id)) {
            const currentPages = slidesRef.current;
            const insertAt = clamp(Number(msg.insert_at) || 0, 0, currentPages.length);
            const next = normalizePages([...currentPages.slice(0, insertAt), p, ...currentPages.slice(insertAt)]);
            slidesRef.current = next;
            setSlides(next);
            strokesByPageRef.current = new Map(next.map((item) => [item.page_id, strokesByPageRef.current.get(item.page_id) || []]));
            const selected = next.findIndex((item) => item.page_id === p.page_id);
            const nextPage = selected >= 0 ? selected + 1 : clamp(Number(msg.page_number) || 1, 1, next.length);
            slideRef.current = nextPage;
            setSlide(nextPage);
            setThumbnailVersion((version) => version + 1);
            setTimeout(redraw, 0);
          }
          slideControlActiveRef.current = true;
          return;
        }
        if (msg.type === "whiteboard_page_deleted") {
          const deletedId = msg.deleted_page_id;
          if (deletedId) {
            deletedPageIdsRef.current.add(deletedId);
            pendingSlideIdsRef.current.delete(deletedId);
            confirmedPageIdsRef.current.delete(deletedId);
          }
          liveRef.current.forEach((stroke, strokeId) => {
            if (stroke.page_id === deletedId) {
              liveRef.current.delete(strokeId);
              committedRef.current.delete(strokeId);
            }
          });
          if (pendingLiveRef.current?.page_id === deletedId) pendingLiveRef.current = null;
          if (pendingLiveRef.current?.page_id === deletedId) pendingLiveRef.current = null;
          const currentPages = slidesRef.current;
          if (deletedId && currentPages.some((item) => item.page_id === deletedId)) {
            const next = normalizePages(currentPages.filter((item) => item.page_id !== deletedId));
            slidesRef.current = next;
            setSlides(next);
            strokesByPageRef.current = new Map(next.map((item) => [item.page_id, strokesByPageRef.current.get(item.page_id) || []]));
            const selected = next.findIndex((item) => item.page_id === msg.page_id);
            const nextPage = selected >= 0 ? selected + 1 : clamp(Number(msg.page_number) || 1, 1, next.length);
            slideRef.current = nextPage;
            setSlide(nextPage);
            setThumbnailVersion((version) => version + 1);
            setTimeout(redraw, 0);
          }
          slideControlActiveRef.current = true;
          return;
        }
        if (msg.type === "whiteboard_pages_updated") {
          const p = normalizePages(msg.pages).filter((page) => !deletedPageIdsRef.current.has(page.page_id));
          const pageIds = new Set(p.map((item) => item.page_id));
          confirmedPageIdsRef.current = pageIds;
          pendingSlideIdsRef.current.forEach((pageId) => {
            if (pageIds.has(pageId)) pendingSlideIdsRef.current.delete(pageId);
          });
          sendWhiteboardQueue();
          liveRef.current.forEach((stroke, strokeId) => {
            if (stroke.page_id && !pageIds.has(stroke.page_id)) liveRef.current.delete(strokeId);
          });
          if (pendingLiveRef.current?.page_id && !pageIds.has(pendingLiveRef.current.page_id)) pendingLiveRef.current = null;
          const oldStrokes = strokesByPageRef.current;
          const activeId = msg.page_id || slidesRef.current[slideRef.current - 1]?.page_id;
          slidesRef.current = p;
          setSlides(p);
          strokesByPageRef.current = new Map(p.map((item) => [item.page_id, oldStrokes.get(item.page_id) || []]));
          const selected = p.findIndex((item) => item.page_id === activeId);
          const next = selected >= 0 ? selected + 1 : clamp(Number(msg.page_number) || 1, 1, p.length);
          slideRef.current = next;
          setSlide(next);
          setThumbnailVersion((version) => version + 1);
        }
        if (msg.type === "whiteboard_state") {
          // Reconcile every socket bootstrap, including reconnects. The server
          // snapshot is authoritative for committed state, while local queued
          // actions are overlaid so an in-flight edit is not lost during recovery.
          const wasInitialized = whiteboardStateInitializedRef.current;
          whiteboardStateInitializedRef.current = true;
          slideControlActiveRef.current = false;
          const incomingPages = normalizePages(msg.pages?.length ? msg.pages : [{ page_number: msg.page_number || 1, image_url: msg.image_url || null }])
            .filter((page) => !deletedPageIdsRef.current.has(page.page_id));
          const pendingStrokes = new Map();
          const pendingDeletes = new Set(deletedStrokeIdsRef.current);
          for (const action of whiteboardQueueRef.current.values()) {
            if (["stroke", "stroke_update"].includes(action.kind) && action.stroke?.id) {
              pendingStrokes.set(action.stroke.id, { ...action.stroke });
            } else if (action.kind === "stroke_delete" && action.stroke_id) {
              pendingDeletes.add(action.stroke_id);
            } else if (action.kind === "undo" && action.stroke_id) {
              pendingDeletes.add(action.stroke_id);
            } else if (action.kind === "clear") {
              (action.stroke_ids || []).forEach((id) => pendingDeletes.add(id));
            }
          }
          const previousPageId = slidesRef.current[slideRef.current - 1]?.page_id;
          const reconciledStrokes = new Map();
          const reconciledPages = incomingPages.map((page) => {
            const serverStrokes = Array.isArray(page.strokes) ? page.strokes : [];
            const byId = new Map();
            serverStrokes.forEach((stroke) => {
              if (stroke?.id && !pendingDeletes.has(stroke.id)) byId.set(stroke.id, stroke);
            });
            for (const [strokeId, stroke] of pendingStrokes) {
              if (!pendingDeletes.has(strokeId) && (stroke.page_id === page.page_id || (!stroke.page_id && Number(stroke.page_number || 1) === page.page_number))) {
                byId.set(strokeId, stroke);
              }
            }
            const strokes = Array.from(byId.values());
            reconciledStrokes.set(page.page_id, strokes);
            return { ...page, strokes };
          });
          confirmedPageIdsRef.current = new Set(reconciledPages.map((page) => page.page_id));
          confirmedPageIdsRef.current.forEach((pageId) => pendingSlideIdsRef.current.delete(pageId));
          if (!wasInitialized) {
            reconciledPages.forEach((page) => {
              page.strokes.forEach((stroke, index) => {
                recordUndoEntry({
                  kind: "create",
                  stroke: { ...stroke },
                  index,
                  page_number: page.page_number,
                  page_id: page.page_id,
                  action_id: `bootstrap:${page.page_id}:${stroke.id}`,
                });
              });
            });
          }
          // Never retain a local-only object merely because it was present before
          // disconnect: it may be a stale preview or a deletion already committed.
          // Only edits still in the reliable action queue are overlaid above.
          strokesByPageRef.current = reconciledStrokes;
          liveRef.current.clear();
          pendingLiveRef.current = null;
          slidesRef.current = reconciledPages;
          setSlides(reconciledPages);
          const selectedPage = wasInitialized ? reconciledPages.findIndex((page) => page.page_id === previousPageId) : -1;
          const nextPage = selectedPage >= 0 ? selectedPage + 1 : clamp(Number(msg.page_number) || 1, 1, reconciledPages.length);
          slideRef.current = nextPage;
          setSlide(nextPage);
          setWhiteboardReady(true);
          sendWhiteboardQueue();
          setThumbnailVersion((version) => version + 1);
          setTimeout(redraw, 0);
        }
        if (msg.type === "whiteboard_live") {
          const p = msg.payload || {};
          const stroke = p.stroke;
          if (!stroke?.id || deletedStrokeIdsRef.current.has(stroke.id)) return;
          const pageNumber = Number(p.page_number) || 1;
          const pageId = p.page_id || currentPageId(pageNumber);
          const committed = (strokesByPageRef.current.get(pageId) || []).find((item) => item.id === stroke.id);
          const committedRevision = Number(committed?._whiteboard_revision) || 0;
          const priorLive = liveRef.current.get(stroke.id);
          const previewGeneration = Number(p.edit_generation || 0);
          const committedGeneration = Number(committed?._whiteboard_edit_generation || 0);
          const previewIsNewerThanCommit = !!committed &&
            !!p.editor_id &&
            String(p.editor_id) === String(committed._whiteboard_editor_id || "") &&
            (previewGeneration > committedGeneration ||
              (p.final && previewGeneration === committedGeneration));
          const staleAgainstCommit = !previewIsNewerThanCommit &&
            (p.base_revision !== undefined ? committedRevision > Number(p.base_revision || 0) :
              (committedRevision > 0 && committedRevision >= Number(p.revision || 0)));
          whiteboardTrace("ws-preview-received", { transport: "websocket", pageId, replace: !!p.replace, final: !!p.final, previewRevision: Number(p.preview_revision) || 0, packetRevision: Number(p.revision) || 0, baseRevision: Number(p.base_revision) || 0, committedRevision, incoming: whiteboardGeometry(stroke), currentCommitted: whiteboardGeometry(committed), currentLive: whiteboardGeometry(priorLive), decision: staleAgainstCommit ? "ignore-stale-against-commit" : "consider-preview" });
          if (staleAgainstCommit) return;
          let live = liveRef.current.get(stroke.id);
          if (!live) {
            live = {
              id: stroke.id,
              tool: stroke.tool,
              color: stroke.color,
              width: stroke.width,
              text: stroke.text,
              points: [],
              page_number: pageNumber,
              page_id: pageId
            };
            liveRef.current.set(stroke.id, live);
          }
          live._whiteboard_edit_generation = Number(p.edit_generation) || 0;
          live._whiteboard_editor_id = p.editor_id || null;
          const fresh = Array.isArray(stroke.points) ? stroke.points : [];
          if (fresh.length) {
            if (p.replace) {
              const revision = Number(p.preview_revision ?? p.revision) || 0;
              if (revision && revision <= (Number(live._preview_revision) || 0)) {
                whiteboardTrace("live-preview-rejected-by-sequence", { transport: "websocket-preview-handler", strokeId: stroke.id, incomingPreviewRevision: revision, currentPreviewRevision: Number(live._preview_revision) || 0, incoming: whiteboardGeometry(stroke), currentLive: whiteboardGeometry(live) });
                return;
              }
              if (revision) live._preview_revision = revision;
              live.points = fresh;
              whiteboardTrace("live-preview-applied", { transport: "websocket-preview-handler", strokeId: stroke.id, previewRevision: revision, incoming: whiteboardGeometry(stroke), resultingLive: whiteboardGeometry(live) });
            } else if (["line", "arrow", "rect", "circle", "text"].includes(stroke.tool)) {
              live.points = fresh.slice(-2);
            } else {
              const previous = live.points.length ? live.points[live.points.length - 1] : null;
              live.points.push(...(previous ? fresh.filter((point) => point.x !== previous.x || point.y !== previous.y) : fresh));
            }
            if (pageId === currentPageId()) redraw();
          }
          return;
        }
        if (msg.type === "whiteboard_event") {
          const p = msg.payload || {};
          if (p.action_id) { if (seenWhiteboardActionIdsRef.current.has(p.action_id)) return; seenWhiteboardActionIdsRef.current.add(p.action_id); if (seenWhiteboardActionIdsRef.current.size > 500) seenWhiteboardActionIdsRef.current.delete(seenWhiteboardActionIdsRef.current.values().next().value); }
          if (p.kind === "page" || p.kind === "slides" || p.kind === "pdf") return;
          if (p.kind === "stroke_delete" && p.stroke_id) {
            const pageId = p.page_id || currentPageId(p.page_number || 1);
            const list = strokesByPageRef.current.get(pageId) || [];
            const index = list.findIndex((stroke) => stroke.id === p.stroke_id);
            const [removed] = index >= 0 ? list.splice(index, 1) : [];
            if (p.undo_entry_id) removeUndoEntry(p.undo_entry_id);
            else if (removed) recordUndoEntry({
              kind: "delete",
              strokes: [{ stroke: { ...removed }, index: Number.isInteger(Number(p.stroke_index)) && Number(p.stroke_index) >= 0 ? Number(p.stroke_index) : index }],
              page_number: Number(p.page_number) || 1,
              page_id: pageId,
              action_id: p.action_id,
            });
            strokesByPageRef.current.set(pageId, list);
            liveRef.current.delete(p.stroke_id);
            committedRef.current.delete(p.stroke_id);
            deletedStrokeIdsRef.current.add(p.stroke_id);
            if (pageId === currentPageId()) redraw();
            setThumbnailVersion((v) => v + 1);
          }
          if (p.kind === "stroke_restore" && p.stroke) {
            const pageNumber = Number(p.page_number) || 1;
            const pageId = p.page_id || currentPageId(pageNumber);
            const list = strokesByPageRef.current.get(pageId) || [];
            if (!list.some((s) => s.id === p.stroke.id)) {
              const incomingIndex = Number(p.stroke_index);
              const index = Math.max(0, Math.min(Number.isInteger(incomingIndex) ? incomingIndex : list.length, list.length));
              list.splice(index, 0, p.stroke);
            }
            if (p.undo_entry_id) removeUndoEntry(p.undo_entry_id);
            strokesByPageRef.current.set(pageId, list);
            deletedStrokeIdsRef.current.delete(p.stroke.id);
            committedRef.current.add(p.stroke.id);
            if (pageId === currentPageId()) redraw();
            setThumbnailVersion((v) => v + 1);
          }
          if (p.kind === "stroke_update" && p.stroke) {
            if (deletedStrokeIdsRef.current.has(p.stroke.id)) return;
            const pageId = p.page_id || currentPageId(p.page_number || 1);
            const list = strokesByPageRef.current.get(pageId) || [];
            const index = list.findIndex((s) => s.id === p.stroke.id);
            const existing = index >= 0 ? list[index] : null;
            const incomingRevision = Number(p.stroke._whiteboard_revision) || 0;
            const existingRevision = Number(existing?._whiteboard_revision) || 0;
            const applyIncoming = !existing || (incomingRevision > 0 ? incomingRevision > existingRevision : existingRevision === 0);
            const activeLive = liveRef.current.get(p.stroke.id);
            const activeLiveGeneration = Number(activeLive?._whiteboard_edit_generation) || 0;
            const incomingGeneration = Number(p.stroke._whiteboard_edit_generation) || 0;
            const incomingEditor = String(p.stroke._whiteboard_editor_id || "");
            const activeLiveEditor = String(activeLive?._whiteboard_editor_id || "");
            const sameEditor = !!incomingEditor && incomingEditor === activeLiveEditor;
            const liveGeometryMatchesCommit = !!activeLive &&
              activeLive.tool === p.stroke.tool &&
              JSON.stringify(activeLive.points || []) === JSON.stringify(p.stroke.points || []);
            // The WebSocket commit can overtake a final preview on the separate
            // WebSocket/LiveKit transports. Keep the newest drag geometry if the
            // commit carries an older generation or conflicting coordinates.
            const preserveNewerPreview = !!activeLive && sameEditor && (
              activeLiveGeneration > incomingGeneration ||
              (activeLiveGeneration === incomingGeneration && !liveGeometryMatchesCommit)
            );
            whiteboardTrace("ws-committed-event", { transport: "websocket", kind: p.kind, actionId: p.action_id || null, pageId, incoming: whiteboardGeometry(p.stroke), current: whiteboardGeometry(existing), incomingRevision, existingRevision, activeLiveGeneration, incomingGeneration, liveGeometryMatchesCommit, preserveNewerPreview, decision: !applyIncoming ? "ignore-equal-or-stale-revision" : preserveNewerPreview ? "keep-newer-live-geometry-and-advance-revision" : "apply-committed-geometry" });
            if (applyIncoming) {
              if (preserveNewerPreview && index >= 0) {
                // Advance revision metadata without replacing the committed points.
                // Otherwise the canvas snaps back as soon as the live overlay clears.
                list[index] = {
                  ...list[index],
                  _whiteboard_revision: Math.max(existingRevision, incomingRevision),
                  _whiteboard_base_revision: Math.max(
                    Number(list[index]._whiteboard_base_revision) || 0,
                    incomingRevision,
                  ),
                  _whiteboard_edit_generation: Math.max(
                    Number(list[index]._whiteboard_edit_generation) || 0,
                    activeLiveGeneration,
                    incomingGeneration,
                  ),
                  _whiteboard_editor_id: incomingEditor || list[index]._whiteboard_editor_id,
                };
              } else if (index >= 0) {
                list[index] = p.stroke;
              } else {
                const incomingIndex = Number(p.stroke_index);
                const insertIndex = Math.max(0, Math.min(Number.isInteger(incomingIndex) ? incomingIndex : list.length, list.length));
                list.splice(insertIndex, 0, p.stroke);
                recordUndoEntry({
                  kind: "create",
                  stroke: { ...p.stroke },
                  index: insertIndex,
                  page_number: Number(p.page_number) || 1,
                  page_id: pageId,
                  action_id: p.action_id || `create:${pageId}:${p.stroke.id}`,
                });
              }
              strokesByPageRef.current.set(pageId, list);
              committedRef.current.add(p.stroke.id);
              if (!preserveNewerPreview) liveRef.current.delete(p.stroke.id);
              if (pageId === currentPageId()) redraw();
              setThumbnailVersion(v => v + 1);
            }
          }
          if (p.kind === "stroke" && p.stroke) {
            if (deletedStrokeIdsRef.current.has(p.stroke.id)) return;
            const pageNumber = Number(p.page_number) || 1; const pageId = p.page_id || currentPageId(pageNumber);
            const list = strokesByPageRef.current.get(pageId) || [];
            const isNewStroke = !list.some((s) => s.id === p.stroke.id);
            if (isNewStroke) {
              const incomingIndex = Number(p.stroke_index);
              const index = Math.max(0, Math.min(Number.isInteger(incomingIndex) ? incomingIndex : list.length, list.length));
              list.splice(index, 0, p.stroke);
              recordUndoEntry({
                kind: "create",
                stroke: { ...p.stroke },
                index,
                page_number: pageNumber,
                page_id: pageId,
                action_id: p.action_id || `create:${pageId}:${p.stroke.id}`,
              });
            }
            strokesByPageRef.current.set(pageId, list);
            committedRef.current.add(p.stroke.id);
            liveRef.current.delete(p.stroke.id);
            if (pageId === currentPageId()) redraw();
            // Student strokes arrive through the committed WebSocket path.
            // Trigger the teacher-only filmstrip thumbnails to redraw as well.
            setThumbnailVersion((version) => version + 1);
          }
          if (p.kind === "undo" && (p.page_id || currentPageId(p.page_number || 1)) === currentPageId()) {
            const list = currentStrokes();
            const removed = p.stroke_id ? list.find((stroke) => stroke.id === p.stroke_id) : list[list.length - 1];
            if (removed) { strokesByPageRef.current.set(currentPageId(), list.filter((stroke) => stroke.id !== removed.id)); liveRef.current.delete(removed.id); committedRef.current.delete(removed.id); deletedStrokeIdsRef.current.add(removed.id); }
            redraw(); setThumbnailVersion((version) => version + 1);
          }
          if (p.kind === "clear") {
            const pageNumber = Number(p.page_number) || 1;
            const pageId = p.page_id || currentPageId(pageNumber);
            const current = strokesByPageRef.current.get(pageId) || [];
            const deleted = current.map((stroke, index) => ({ stroke: { ...stroke }, index }));
            if (p.undo_entry_id) removeUndoEntry(p.undo_entry_id);
            else if (deleted.length) recordUndoEntry({ kind: "delete", strokes: deleted, page_number: pageNumber, page_id: pageId, action_id: p.action_id });
            const ids = new Set([...(Array.isArray(p.stroke_ids) ? p.stroke_ids : []), ...current.map((stroke) => stroke.id), ...Array.from(liveRef.current.values()).filter((stroke) => stroke.page_id === pageId || Number(stroke.page_number) === pageNumber).map((stroke) => stroke.id)]);
            ids.forEach((id) => { deletedStrokeIdsRef.current.add(id); liveRef.current.delete(id); committedRef.current.delete(id); });
            
            strokesByPageRef.current.set(pageId, []);
            if (pageId === currentPageId()) redraw();
            setThumbnailVersion((version) => version + 1);
          }
          if (p.kind === "slides") {
            const next = normalizePages(p.pages);
            const oldStrokes = strokesByPageRef.current;
            slidesRef.current = next;
            setSlides(next);
            const nextPage = clamp(Number(p.page_number) || 1, 1, next.length);
            slideRef.current = nextPage;
            setSlide(nextPage);
            strokesByPageRef.current = new Map(next.map((x) => [x.page_id, oldStrokes.get(x.page_id) || []]));
            setThumbnailVersion((version) => version + 1);
            redraw();
          }
          if (p.kind === "pdf") {
            const next = normalizePages(p.pages);
            const oldStrokes = strokesByPageRef.current;
            slidesRef.current = next;
            setSlides(next);
            slideRef.current = 1;
            setSlide(1);
            strokesByPageRef.current = new Map(next.map((x) => [x.page_id, oldStrokes.get(x.page_id) || []]));
            setThumbnailVersion((version) => version + 1);
            redraw();
          }
          if (p.kind === "page") {
            const next = clamp(Number(p.page_number) || 1, 1, slidesRef.current.length);
            slideRef.current = next;
            setSlide(next);
            strokesByPageRef.current.set(currentPageId(next), strokesByPageRef.current.get(currentPageId(next)) || []);
            redraw();
          }
        }
        if (msg.type === "extend_prompt") setNotice(`Class ends in about ${Math.ceil(msg.seconds_remaining / 60)} minutes.`);
        if (msg.type === "class_extended") { setDeadline(msg.new_deadline); setExtensionUsed(true); setTimerRunning(true); }
        if (msg.type === "session_ended") {
          classFinalizedRef.current = true;
          setEnding(true);
          setShowNoShowPrompt(false);
          if (msg.reason === "student_no_show" || msg.reason === "class_cancelled") {
            navigate(isTeacher ? "/dashboard/teacher" : "/dashboard/student");
            return;
          }
          setShowReview(true);
          api.get(`/classroom/sessions/${sessionId}/notes`).then((r) => setNotesUrl(r.data.pdf_url)).catch(() => { });
        }
      };

      nextSocket.onclose = (event) => {
        clearTimeout(whiteboardAckTimerRef.current);
        whiteboardAckTimerRef.current = null;
        whiteboardInFlightActionRef.current = null;
        whiteboardSentOnSocketRef.current.clear();
        if (disposedRef.current) return;
        if (event.code === 4409) {
          classFinalizedRef.current = true;
          api.get(`/classroom/sessions/${sessionId}`).then(({ data }) => {
            if (String(data.booking_status || "").toLowerCase() === "completed") {
              setEnding(true);
              setShowReview(true);
              api.get(`/classroom/sessions/${sessionId}/notes`).then((r) => setNotesUrl(r.data.pdf_url)).catch(() => { });
            } else {
              navigate(isTeacher ? "/dashboard/teacher" : "/dashboard/student");
            }
          }).catch(() => navigate(isTeacher ? "/dashboard/teacher" : "/dashboard/student"));
          return;
        }
        if ([4401, 4403, 4404].includes(event.code)) {
          setNotice(event.code === 4401
            ? "Classroom authentication failed. Please refresh and rejoin."
            : "This account cannot join the classroom session.");
          return;
        }
        reconnectTimer = setTimeout(connectWebSocket, 2500);
      };
    };

    const connectLiveKit = async () => {
      try {
        setStatus("Authorizing…");
        const { data } = await api.post("/classroom/join-token", { session_id: sessionId });
        if (disposedRef.current) return;

        if (roomRef.current) {
          roomRef.current.disconnect();
          roomRef.current = null;
        }

        // Screen-share video is rendered as a conditional whiteboard overlay. Adaptive
        // Stream can classify that initially hidden overlay as invisible and pause its
        // video layer; keep subscription/rendering stable for this classroom layout.
        const room = new Room({ adaptiveStream: false, dynacast: true });
        roomRef.current = room;

        const localVideoTarget = isTeacher ? "local-video" : "remote-video";
        const remoteVideoTarget = isTeacher ? "remote-video" : "local-video";
        const attachLocalPublication = (publication) => {
          const track = publication?.track;
          if (!track) return;
          if (publication.source === Track.Source.Camera) {
            attachMedia(track, localVideoTarget, true);
            setCamera(!publication.isMuted);
          } else if (publication.source === Track.Source.Microphone) {
            attachMedia(track, "local-audio", true);
            setMic(!publication.isMuted);
          } else if (publication.source === Track.Source.ScreenShare) {
            attachMedia(track, "local-screen", true);
            setScreen(!publication.isMuted);
          }
        };
        const isScreenShareVideo = (publication) => {
          const source = String(publication?.source || "").toLowerCase();
          return publication?.kind === Track.Kind.Video &&
            (publication.source === Track.Source.ScreenShare || source === "screen_share" || source === "screen_share_video");
        };
        const subscribeToRemoteScreenShares = (participant) => {
          participant?.trackPublications?.forEach((publication) => {
            if (!isScreenShareVideo(publication)) return;
            try {
              // Recover shares already published when the other participant joins/reconnects.
              publication.setSubscribed(true);
            } catch (error) {
              console.error("[Dexmy screen share] Could not request remote subscription", error);
            }
          });
        };
        const attachRemotePublication = (publication, participant, subscribedTrack = null) => {
          // TrackSubscribed supplies the live track directly; use it rather than depending on
          // publication.track being populated at the exact moment the event is handled.
          const track = subscribedTrack || publication?.track;
          if (!track || !publication) return;
          if (publication.source === Track.Source.Camera) {
            attachMedia(track, remoteVideoTarget, false);
            if (participant?.name) setPeerName(participant.name);
          } else if (publication.source === Track.Source.Microphone) {
            attachMedia(track, "remote-audio", false);
          } else if (isScreenShareVideo(publication)) {
            console.info("[Dexmy screen share] Remote screen-share track subscribed", {
              participant: participant?.identity,
              source: publication.source,
              trackSid: track.sid || publication.trackSid || null,
            });
            // attachMedia owns attachment and playback. Calling play() again here
            // races the initial play request and can abort playback in Chromium.
            attachMedia(track, "remote-screen", true);
            setRemoteScreen(true);
          }
        };
        const reattachTracks = () => {
          room.localParticipant.trackPublications.forEach(attachLocalPublication);
          room.remoteParticipants.forEach((participant) => {
            subscribeToRemoteScreenShares(participant);
            participant.trackPublications.forEach((publication) => attachRemotePublication(publication, participant));
          });
        };
        const restoreMediaState = async () => {
          const participant = room.localParticipant;
          if (!participant) return;
          try {
            await participant.setMicrophoneEnabled(micStateRef.current);
            setMic(micStateRef.current);
          } catch { }
          try {
            await participant.setCameraEnabled(cameraStateRef.current);
            setCamera(cameraStateRef.current);
          } catch { }
          reattachTracks();
        };

        room.on(RoomEvent.ParticipantConnected, (participant) => {
          if (participant?.name) setPeerName(participant.name);
          subscribeToRemoteScreenShares(participant);
        });
        room.on(RoomEvent.TrackPublished, (publication, participant) => {
          if (participant && isScreenShareVideo(publication)) {
            console.info("[Dexmy screen share] Remote screen-share track published", {
              participant: participant.identity,
              source: publication.source,
              trackSid: publication.trackSid || null,
            });
            subscribeToRemoteScreenShares(participant);
          }
        });
        room.on(RoomEvent.Reconnecting, () => setStatus("Reconnecting video…"));
        room.on(RoomEvent.ParticipantPermissionsChanged, (previousPermissions, participant) => {
          if (participant !== room.localParticipant) return;
          const sources = participant.permissions?.canPublishSources;
          if (Array.isArray(sources) && sources.includes(Track.Source.ScreenShare)) {
            setScreenShareReady(true);
            setPermissions((current) => ({ ...current, screen_share: true }));
            setNotice("Screen sharing permission enabled.");
          } else if (Array.isArray(sources)) {
            setScreenShareReady(false);
            setPermissions((current) => ({ ...current, screen_share: false }));
          }
        });
        room.on(RoomEvent.Reconnected, () => {
          setStatus("Live");
          setTimeout(() => { restoreMediaState(); }, 0);
        });
        room.on(RoomEvent.Disconnected, () => {
          if (!disposedRef.current) setStatus("Reconnecting video…");
        });
        room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
          if (!participant) return;
          attachRemotePublication(publication, participant, track);
        });
        room.on(RoomEvent.TrackSubscriptionFailed, (trackSid, participant, reason) => {
          console.error("[Dexmy screen share] Track subscription failed", {
            trackSid,
            participant: participant?.identity,
            reason,
          });
          if (reason) setNotice("A shared video could not be received. Please stop sharing and start again.");
        });
        room.on(RoomEvent.LocalTrackPublished, (publication) => attachLocalPublication(publication));
        room.on(RoomEvent.LocalTrackUnpublished, (publication) => {
          detachMedia(publication.track, publication);
          if (publication.source === Track.Source.Camera) setCamera(false);
          else if (publication.source === Track.Source.Microphone) setMic(false);
          else if (publication.source === Track.Source.ScreenShare) {
            setScreen(false);
            // Force-hide the local overlay even if detachMedia cannot match the track SID.
            clearScreenOverlay("local-screen");
            restoreWhiteboardAfterScreenShare();
          }
        });
        room.on(RoomEvent.TrackUnpublished, (publication, participant) => {
          if (isScreenShareVideo(publication)) {
            console.info("[Dexmy screen share] Remote screen-share track unpublished", {
              participant: participant?.identity,
              trackSid: publication.trackSid || null,
              isPublished: publication.isPublished,
              roomState: room.state,
            });
            detachMedia(publication.track, publication);
            setRemoteScreen(false);
            restoreWhiteboardAfterScreenShare();
          }
        });
        room.on(RoomEvent.TrackUnsubscribed, (track, publication, participant) => {
          const isScreenShare = isScreenShareVideo(publication);
          if (isScreenShare) {
            console.warn("[Dexmy screen share] Remote screen-share track unsubscribed", {
              participant: participant?.identity,
              trackSid: publication.trackSid || track?.sid || null,
              isPublished: publication.isPublished,
              isSubscribed: publication.isSubscribed,
              roomState: room.state,
            });
          }
          detachMedia(track, publication);
          if (isScreenShare) {
            setRemoteScreen(false);
            restoreWhiteboardAfterScreenShare();
            // A transient unsubscribe must not leave the student with a blank
            // whiteboard while the publisher is still sharing. Recover only if
            // LiveKit still reports this publication as published.
            if (publication.isPublished && room.state === "connected") {
              setTimeout(() => {
                if (disposedRef.current || roomRef.current !== room || room.state !== "connected") return;
                const current = participant?.trackPublications?.get(publication.trackSid);
                if (!current || !current.isPublished || current.isSubscribed) return;
                console.warn("[Dexmy screen share] Retrying subscription to still-published screen share", {
                  participant: participant?.identity,
                  trackSid: current.trackSid || null,
                });
                try {
                  current.setSubscribed(true);
                } catch (error) {
                  console.error("[Dexmy screen share] Screen-share resubscription retry failed", error);
                }
              }, 350);
            }
          }
        });
        room.on(RoomEvent.DataReceived, (payload, participant, kind, topic) => {
          if (!participant || !topic) return;
          let msg;
          try { msg = JSON.parse(decoder.decode(payload)); } catch { return; }
          if (msg.type === "classroom_chat" && topic === CHAT_TOPIC) {
            appendChatMessage(msg.payload || {});
            return;
          }
          // LiveKit data is peer-to-peer; reject student previews unless the
          // teacher-authorized permission state allows annotation.
          if (isTeacher && !permissionsRef.current.annotate) return;
          if (msg.type === "whiteboard_live" && topic === LIVE_TOPIC) {
            const p = msg.payload || {};
            const stroke = p.stroke;
            if (!stroke?.id || deletedStrokeIdsRef.current.has(stroke.id)) return;
            const pageNumber = Number(p.page_number) || 1;
            const pageId = p.page_id || currentPageId(pageNumber);
            const committed = (strokesByPageRef.current.get(pageId) || []).find((item) => item.id === stroke.id);
            const committedRevision = Number(committed?._whiteboard_revision) || 0;
            const priorLive = liveRef.current.get(stroke.id);
            const previewGeneration = Number(p.edit_generation || 0);
            const committedGeneration = Number(committed?._whiteboard_edit_generation || 0);
            const previewIsNewerThanCommit = !!committed &&
              !!p.editor_id &&
              String(p.editor_id) === String(committed._whiteboard_editor_id || "") &&
              (previewGeneration > committedGeneration ||
                (p.final && previewGeneration === committedGeneration));
            const staleAgainstCommit = !previewIsNewerThanCommit &&
              (p.base_revision !== undefined ? committedRevision > Number(p.base_revision || 0) :
                (committedRevision > 0 && committedRevision >= Number(p.revision || 0)));
            whiteboardTrace("livekit-preview-received", { transport: "livekit", sender: participant.identity || null, pageId, replace: !!p.replace, final: !!p.final, previewRevision: Number(p.preview_revision) || 0, packetRevision: Number(p.revision) || 0, baseRevision: Number(p.base_revision) || 0, committedRevision, incoming: whiteboardGeometry(stroke), currentCommitted: whiteboardGeometry(committed), currentLive: whiteboardGeometry(priorLive), decision: staleAgainstCommit ? "ignore-stale-against-commit" : "consider-preview" });
            if (staleAgainstCommit) return;
            let live = liveRef.current.get(stroke.id);
            if (!live) {
              live = { ...stroke, points: [], page_number: pageNumber, page_id: pageId };
              liveRef.current.set(stroke.id, live);
            }
            live._whiteboard_edit_generation = Number(p.edit_generation) || 0;
            live._whiteboard_editor_id = p.editor_id || null;
            const fresh = Array.isArray(stroke.points) ? stroke.points : [];
            if (fresh.length) {
              if (p.replace) {
                const revision = Number(p.preview_revision ?? p.revision) || 0;
                if (revision && revision <= (Number(live._preview_revision) || 0)) {
                  whiteboardTrace("live-preview-rejected-by-sequence", { transport: "livekit-preview-handler", strokeId: stroke.id, incomingPreviewRevision: revision, currentPreviewRevision: Number(live._preview_revision) || 0, incoming: whiteboardGeometry(stroke), currentLive: whiteboardGeometry(live) });
                  return;
                }
                if (revision) live._preview_revision = revision;
                live.points = fresh;
                whiteboardTrace("live-preview-applied", { transport: "livekit-preview-handler", strokeId: stroke.id, previewRevision: revision, incoming: whiteboardGeometry(stroke), resultingLive: whiteboardGeometry(live) });
              } else if (["line", "arrow", "rect", "circle", "text"].includes(stroke.tool)) {
                live.points = fresh.slice(-2);
              } else {
                const previous = live.points.length ? live.points[live.points.length - 1] : null;
                live.points.push(...(previous ? fresh.filter((point) => point.x !== previous.x || point.y !== previous.y) : fresh));
              }
              if (pageId === currentPageId()) redraw();
            }
            if (p.final) {
              // Keep the preview until the committed WebSocket action replaces it.
              live.final = true;
            }
            return;
          }
          if (msg.type === "classroom_control" && topic === CONTROL_TOPIC) {
            const control = msg.payload || {};
            if ((control.kind === "whiteboard_undo" || control.kind === "whiteboard_delete") && control.stroke_id) {
              const pageNumber = Number(control.page_number) || 1;
              const pageId = control.page_id || currentPageId(pageNumber);
              const strokeId = control.stroke_id;
              const list = strokesByPageRef.current.get(pageId) || [];
              const index = list.findIndex((stroke) => stroke.id === strokeId);
              const [removed] = index >= 0 ? list.splice(index, 1) : [];
              if (control.kind === "whiteboard_undo") {
                removeUndoEntry(control.undo_entry_id);
              } else if (removed) {
                recordUndoEntry({
                  kind: "delete",
                  strokes: [{ stroke: { ...removed }, index }],
                  page_number: pageNumber,
                  page_id: pageId,
                  action_id: control.action_id,
                });
              }
              strokesByPageRef.current.set(pageId, list);
              liveRef.current.delete(strokeId);
              committedRef.current.delete(strokeId);
              deletedStrokeIdsRef.current.add(strokeId);
              if (pageId === currentPageId()) redraw();
              setThumbnailVersion((version) => version + 1);
              return;
            }
            if (control.kind === "whiteboard_clear") {
              const pageNumber = Number(control.page_number) || 1;
              const pageId = control.page_id || currentPageId(pageNumber);
              const current = strokesByPageRef.current.get(pageId) || [];
              const deleted = [
                ...current.map((stroke, index) => ({ stroke: { ...stroke }, index })),
                ...Array.from(liveRef.current.values())
                  .filter((stroke) => (stroke.page_id === pageId || Number(stroke.page_number) === pageNumber) && !current.some((item) => item.id === stroke.id))
                  .map((stroke) => ({ stroke: { ...stroke }, index: -1 })),
              ];
              if (deleted.length) recordUndoEntry({
                kind: "delete",
                strokes: deleted,
                page_number: pageNumber,
                page_id: pageId,
                action_id: control.action_id,
              });
              const ids = new Set([...deleted.map(({ stroke }) => stroke.id), ...(control.stroke_ids || [])]);
              ids.forEach((id) => { deletedStrokeIdsRef.current.add(id); liveRef.current.delete(id); committedRef.current.delete(id); });
              
              strokesByPageRef.current.set(pageId, []);
              if (pageId === currentPageId()) redraw();
              setThumbnailVersion((version) => version + 1);
              return;
            }
            const p = msg.payload || {};
            if (p.kind === "grid") {
              setGrid(Boolean(p.enabled));
              return;
            }
            slideControlActiveRef.current = true;
            if (p.kind === "slide_added") {
              if (p.page?.page_id && deletedPageIdsRef.current.has(p.page.page_id)) return;
              if (p.page?.page_id && !confirmedPageIdsRef.current.has(p.page.page_id)) pendingSlideIdsRef.current.add(p.page.page_id);
              if (p.page?.page_id && !slidesRef.current.some((item) => item.page_id === p.page.page_id)) {
                const currentPages = slidesRef.current;
                const insertAt = clamp(Number(p.insert_at) || 0, 0, currentPages.length);
                const next = normalizePages([...currentPages.slice(0, insertAt), p.page, ...currentPages.slice(insertAt)]);
                slidesRef.current = next;
                setSlides(next);
                strokesByPageRef.current = new Map(next.map((item) => [item.page_id, strokesByPageRef.current.get(item.page_id) || []]));
                const selected = next.findIndex((item) => item.page_id === p.page.page_id);
                const nextPage = selected >= 0 ? selected + 1 : clamp(Number(p.page_number) || 1, 1, next.length);
                slideRef.current = nextPage;
                setSlide(nextPage);
                setThumbnailVersion((version) => version + 1);
                setTimeout(redraw, 0);
              }
              return;
            }
            if (p.kind === "slide_deleted") {
              const deletedId = p.page_id;
              if (deletedId) {
                deletedPageIdsRef.current.add(deletedId);
                pendingSlideIdsRef.current.delete(deletedId);
                confirmedPageIdsRef.current.delete(deletedId);
              }
              liveRef.current.forEach((stroke, strokeId) => {
                if (stroke.page_id === deletedId) liveRef.current.delete(strokeId);
              });
              if (pendingLiveRef.current?.page_id === deletedId) pendingLiveRef.current = null;
              const currentPages = slidesRef.current;
              if (deletedId && currentPages.some((item) => item.page_id === deletedId)) {
                const next = normalizePages(currentPages.filter((item) => item.page_id !== deletedId));
                slidesRef.current = next;
                setSlides(next);
                strokesByPageRef.current = new Map(next.map((item) => [item.page_id, strokesByPageRef.current.get(item.page_id) || []]));
                const selected = next.findIndex((item) => item.page_id === p.active_page_id);
                const nextPage = selected >= 0 ? selected + 1 : clamp(Number(p.page_number) || 1, 1, next.length);
                slideRef.current = nextPage;
                setSlide(nextPage);
                setThumbnailVersion((version) => version + 1);
                setTimeout(redraw, 0);
              }
              return;
            }
            if (p.kind === "slides") {
              const next = normalizePages(p.pages).filter((page) => !deletedPageIdsRef.current.has(page.page_id));
              const pageIds = new Set(next.map((item) => item.page_id));
              const confirmedPageIds = new Set((p.confirmed_page_ids || Array.from(pageIds)).filter((pageId) => pageIds.has(pageId)));
              confirmedPageIdsRef.current = confirmedPageIds;
              pendingSlideIdsRef.current.forEach((pageId) => {
                if (!pageIds.has(pageId) || confirmedPageIds.has(pageId)) pendingSlideIdsRef.current.delete(pageId);
              });
              liveRef.current.forEach((stroke, strokeId) => {
                if (stroke.page_id && !pageIds.has(stroke.page_id)) liveRef.current.delete(strokeId);
              });
              if (pendingLiveRef.current?.page_id && !pageIds.has(pendingLiveRef.current.page_id)) pendingLiveRef.current = null;
              slidesRef.current = next;
              setSlides(next);
              const nextPage = clamp(Number(p.page_number) || 1, 1, next.length);
              slideRef.current = nextPage;
              setSlide(nextPage);
              strokesByPageRef.current = new Map(next.map((x) => [x.page_id, strokesByPageRef.current.get(x.page_id) || []]));
              setTimeout(redraw, 0);
            } else if (p.kind === "page") {
              const next = clamp(Number(p.page_number) || 1, 1, slidesRef.current.length);
              slideRef.current = next;
              setSlide(next);
              strokesByPageRef.current.set(currentPageId(next), strokesByPageRef.current.get(currentPageId(next)) || []);
              setTimeout(redraw, 0);
            } else if (p.kind === "pdf") {
              const next = normalizePages(p.pages);
              slidesRef.current = next;
              setSlides(next);
              slideRef.current = 1;
              setSlide(1);
              strokesByPageRef.current = new Map(next.map((x) => [x.page_id, []]));
              setTimeout(redraw, 0);
            }
            return;
          }
        });

        await room.connect(data.livekit_url, data.livekit_token);
        if (disposedRef.current) {
          room.disconnect();
          if (roomRef.current === room) roomRef.current = null;
          return;
        }
        setStatus("Live");
        room.remoteParticipants.forEach((participant) => {
          if (participant?.name) setPeerName(participant.name);
        });
        reattachTracks();
        connectWebSocket();
      } catch (error) {
        if (!disposedRef.current) {
          if (roomRef.current) {
            roomRef.current.disconnect();
            roomRef.current = null;
          }
          setStatus(error.response?.data?.detail || error.message || "Unable to join classroom");
          reconnectTimer = setTimeout(connectLiveKit, 3500);
        }
      }
    };

    connectLiveKit();

    return () => {
      disposedRef.current = true;
      clearTimeout(reconnectTimer);
      clearTimeout(snapshotTimerRef.current);
      clearTimeout(whiteboardAckTimerRef.current);
      clearInterval(reliableStrokeTimerRef.current);
      socket?.close();
      if (wsRef.current === socket) wsRef.current = null;
      roomRef.current?.disconnect();
      roomRef.current = null;
    };
  }, [hasEntered, sessionId, user, wsUrl, isTeacher, navigate, redraw, renderStroke, currentStrokes]);
  const sendMessage = (event) => {
    event.preventDefault();
    const text = message.trim().slice(0, 4000);
    if (!text) return;
    if (!publishChatMessage({ message_id: newId(), message_text: text })) {
      setNotice("Chat is reconnecting. Please try again in a moment.");
      return;
    }
    setChat((items) => [...items, { mine: true, text }]);
    setMessage("");
  };
  const setPermission = (permission, granted) => {
    if (!studentId) {
      setNotice("Waiting for the student to join.");
      return;
    }
    if (!send({ type: "permission_update", target_user_id: studentId, permission, granted })) {
      setNotice("Classroom connection is reconnecting. Permission was not changed; please try again.");
      return;
    }
    setNotice(`${permission === "screen_share" ? "Screen sharing" : permission === "annotate" ? "Whiteboard annotation" : permission === "mic" ? "Microphone" : "Camera"} permission is being applied…`);
  };
  const endClass = async () => {
    if (!isTeacher || ending) return;
    setConfirmEnd(false);
    setEnding(true);
    try {
      // Flush any page snapshots queued while navigating slides, then persist
      // the currently visible page before asking the backend to generate notes.
      await Promise.all([...pendingSnapshotPromisesRef.current]);
      await saveSnapshotNow(slideRef.current);
      const { data } = await api.post(`/classroom/sessions/${sessionId}/end`);
      classFinalizedRef.current = true;
      if (data?.reason === "student_no_show") {
        navigate(isTeacher ? "/dashboard/teacher" : "/dashboard/student");
        return;
      }
      if (data?.pdf_url) setNotesUrl(data.pdf_url);
      setShowReview(true);
    } catch (error) {
      setEnding(false);
      setNotice(error.response?.data?.detail || "Could not end class.");
    }
  };
  const controlsAllowed = timerRunning && timer !== null && timer > 0 && timer <= 300;
  const localVideoName = user?.name || user?.full_name || user?.display_name || user?.email || (isTeacher ? "Teacher" : "Student");
  const remoteVideoName = peerName || (isTeacher ? "Student" : "Teacher");
  const videoControl = (kind, active, label) => <button type="button" title={label} aria-label={label} onClick={() => media(kind)} className={`classroom-video-control ${active ? "active" : ""}`}>{kind === "mic" ? (active ? "🎙" : "🔇") : kind === "camera" ? (active ? "▣" : "▢") : "↗"}</button>;
  return <div data-classroom-role={isTeacher ? "teacher" : "student"} className="dexmy-classroom-shell h-[100dvh] w-full overflow-hidden bg-[#0b1020] text-white flex flex-col select-none">
    {!hasEntered && <div className="fixed inset-0 z-[200] grid place-items-center bg-[#050914]/95 p-4"><div className="w-full max-w-3xl rounded-2xl border border-white/10 bg-[#111827] p-5 sm:p-7 shadow-2xl"><div className="text-xl font-semibold">Set up your camera and microphone</div><p className="mt-2 text-sm text-slate-400">Check your camera and choose the devices you want to use before entering the classroom.</p><div className="mt-5 grid gap-5 md:grid-cols-2"><div><div className="mb-2 text-sm font-medium">Camera preview</div><div className="aspect-video overflow-hidden rounded-xl bg-black"><video ref={previewRef} autoPlay muted playsInline className="h-full w-full object-cover" /></div><label className="mt-3 block text-xs text-slate-400">Camera</label><select value={selectedCameraId} onChange={(event) => setSelectedCameraId(event.target.value)} className="mt-1 w-full rounded-lg border border-white/10 bg-[#0b1020] p-3 text-sm" disabled={!cameraDevices.length}><option value="">Default camera</option>{cameraDevices.map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || `Camera ${index + 1}`}</option>)}</select></div><div><div className="mb-2 text-sm font-medium">Microphone</div><div className="flex aspect-video items-center justify-center rounded-xl bg-black/40"><div className="text-center"><div className="text-4xl">🎙</div><div className="mt-2 text-xs text-slate-400">Selected microphone</div></div></div><label className="mt-3 block text-xs text-slate-400">Microphone</label><select value={selectedMicrophoneId} onChange={(event) => setSelectedMicrophoneId(event.target.value)} className="mt-1 w-full rounded-lg border border-white/10 bg-[#0b1020] p-3 text-sm" disabled={!microphoneDevices.length}><option value="">Default microphone</option>{microphoneDevices.map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || `Microphone ${index + 1}`}</option>)}</select></div></div>{deviceError && <div className="mt-3 text-xs text-amber-300">{deviceError}</div>}<div className="mt-6 flex justify-end"><button onClick={enterClassroom} className="rounded-xl bg-red-600 px-6 py-3 text-sm font-semibold hover:bg-red-500">Enter classroom</button></div></div></div>}
    <div className="classroom-mobile-orientation"><div><strong>Rotate your device</strong><span>Dexmy Classroom is optimized for landscape mode on mobile.</span></div></div>
    <header className="h-14 shrink-0 px-4 border-b border-white/10 bg-[#111827] flex items-center justify-between"><div className="flex items-center gap-2 min-w-0"><b className="truncate">{classTitle}</b><span className="classroom-secure-badge">● Secure</span></div><div className="flex items-center gap-2 text-xs text-slate-400">{timer !== null && <span className="classroom-timer-badge font-mono">{Math.floor(timer / 60)}:{String(timer % 60).padStart(2, "0")}</span>}{isTeacher && <><span className={controlsAllowed ? "rounded bg-amber-400/15 px-2 py-1 text-[10px] font-semibold text-amber-200" : "rounded bg-white/5 px-2 py-1 text-[10px] text-slate-400"}>{controlsAllowed ? "Controls enabled" : "End class and +5 min enabled in last 5 minutes only"}</span><button onClick={() => send({ type: "extend_class" })} disabled={!controlsAllowed || ending || extensionUsed} title={extensionUsed ? "The 5-minute extension has already been used" : "Available only in the last 5 minutes"} className="classroom-header-action disabled:cursor-not-allowed disabled:opacity-40">+5 min</button><button onClick={() => setConfirmEnd(true)} disabled={!controlsAllowed || ending} title="Available only in the last 5 minutes" className="classroom-header-action classroom-header-end disabled:cursor-not-allowed disabled:opacity-40">{ending ? "Ending…" : "End class"}</button></>}</div></header>
    <main className="flex-1 min-h-0 flex overflow-hidden"><section className="flex-1 min-w-0 flex flex-col">
      <div className={`classroom-toolbar-content flex items-center gap-1 border-b border-white/10 bg-[#0f172a] ${toolbarCollapsed ? "classroom-toolbar-content-collapsed" : ""}`}>
        <button type="button" title={toolbarCollapsed ? "Expand toolbar" : "Collapse toolbar"} aria-label={toolbarCollapsed ? "Expand toolbar" : "Collapse toolbar"} onClick={() => setToolbarCollapsed((value) => !value)} className="classroom-tool-button classroom-toolbar-toggle"><ToolIcon id={toolbarCollapsed ? "expand" : "collapse"} /></button>
        {!toolbarCollapsed && <>
          {TOOLS.map(([id, label]) => <button key={id} type="button" title={label} aria-label={label} disabled={!canAnnotate} onClick={() => setTool(id)} className={`classroom-tool-button ${tool === id ? "active" : ""}`}><ToolIcon id={id} /></button>)}
          <button type="button" title="Undo" aria-label="Undo" disabled={!canAnnotate} onClick={undo} className="classroom-tool-button"><ToolIcon id="undo" /></button>
          <button type="button" title="Clear board" aria-label="Clear board" disabled={!canManageWhiteboard} onClick={clearBoard} className="classroom-tool-button"><ToolIcon id="clear" /></button>
          <button type="button" title="Grid" aria-label="Grid" disabled={!canManageWhiteboard} onClick={() => setGrid((v) => { const next = !v; publishControl({ kind: "grid", enabled: next }); return next; })} className={`classroom-tool-button ${grid ? "active" : ""}`}><ToolIcon id="grid" /></button>
          <button type="button" title="Add slide" aria-label="Add slide" disabled={!canManageWhiteboard} onClick={addSlide} className="classroom-tool-button"><ToolIcon id="slide" /></button>
          {isTeacher && <button type="button" title="Permissions" aria-label="Permissions" onClick={() => setShowPermissions((v) => !v)} className={`classroom-tool-button ${showPermissions ? "active" : ""}`}><ToolIcon id="permissions" /></button>}
          <input type="color" title="Pen color" aria-label="Pen color" value={color} onChange={(e) => setColor(e.target.value)} disabled={!canAnnotate} className="classroom-tool-color disabled:opacity-40" />
          <input type="range" title="Stroke width" aria-label="Stroke width" min="1" max="18" value={width} onChange={(e) => setWidth(Number(e.target.value))} disabled={!canAnnotate} className="classroom-tool-width disabled:opacity-40" />
        </>}
      </div>
      <div className="flex-1 min-h-0 flex items-center justify-center p-3 bg-[#070b16]"><div className="relative w-full max-w-[calc(100vh*1.777)] max-h-full aspect-video rounded-xl overflow-hidden bg-white shadow-2xl classroom-whiteboard-frame">{slides[slide - 1]?.image_url && <img src={slides[slide - 1].image_url} alt="PDF page" className="absolute inset-0 w-full h-full object-contain pointer-events-none" />}<canvas key={whiteboardCanvasEpoch} ref={canvasRef} width={W} height={H} className={`absolute inset-0 w-full h-full touch-none ${!canAnnotate ? "cursor-default" : "cursor-crosshair"}`} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp} />{!whiteboardReady && <div className="absolute inset-0 z-10 grid place-items-center bg-white text-sm text-slate-500" aria-live="polite">Connecting to shared whiteboard…</div>}<div id="remote-screen" data-active="false" className="classroom-screen-overlay classroom-remote-screen" aria-label="Remote shared screen"><video muted autoPlay playsInline /></div><div id="local-screen" data-active="false" className="classroom-screen-overlay classroom-local-screen" aria-label="Your shared screen"><video muted autoPlay playsInline /></div>{hasEntered && !ending && !showReview && !classFinalizedRef.current && <div className="absolute inset-0 z-[70] pointer-events-none overflow-hidden" aria-hidden="true">
  <img src="/dexmy-logo-bg-removed.png" alt="" draggable="false" className="absolute left-[20px] top-[12px] h-[34px] w-auto max-w-[140px] object-contain opacity-90" />
</div>}{slides.length > 1 && <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-20 flex gap-2 bg-black/70 rounded-xl px-2 py-1.5"><button disabled={!isTeacher} onClick={() => changeSlide(slide - 1)} className="disabled:opacity-40">‹</button><span className="text-xs px-2">Slide {slide}/{slides.length}</span><button disabled={!isTeacher} onClick={() => changeSlide(slide + 1)} className="disabled:opacity-40">›</button></div>}</div></div>
      {isTeacher && <div className={`classroom-filmstrip-wrap shrink-0 border-t border-white/10 bg-[#111827] ${filmstripCollapsed ? "classroom-filmstrip-collapsed" : ""}`}>
        <button type="button" title={filmstripCollapsed ? "Expand pages" : "Collapse pages"} aria-label={filmstripCollapsed ? "Expand pages" : "Collapse pages"} onClick={() => setFilmstripCollapsed((value) => !value)} className="classroom-filmstrip-toggle"><ToolIcon id={filmstripCollapsed ? "expand" : "collapse"} /><ToolIcon id="film" /><span>{slide}/{slides.length}</span></button>
        {!filmstripCollapsed && <div className="h-[100px] px-3 py-2 flex items-center gap-3 overflow-x-auto classroom-page-filmstrip">
          {slides.map((page, index) => <PageThumbnail key={page.page_id} page={page} number={index + 1} active={slide === index + 1} canSelect={canManageWhiteboard} canDelete={canManageWhiteboard && slides.length > 1} onSelect={() => changeSlide(index + 1)} onDelete={() => deleteSlide(page)} strokes={strokesByPageRef.current.get(page.page_id) || []} version={thumbnailVersion} />)}
        </div>}
      </div>}
      <div className="h-16 shrink-0 border-t border-white/10 bg-[#111827] flex items-center justify-center gap-2 classroom-legacy-controls"><button onClick={() => media("mic")} className="h-10 px-4 rounded-full bg-white/10 text-xs">{mic ? "Mute" : "Mic"}</button><button onClick={() => media("camera")} className="h-10 px-4 rounded-full bg-white/10 text-xs">{camera ? "Camera off" : "Camera"}</button><button onClick={() => media("screen")} className="h-10 px-4 rounded-full bg-white/10 text-xs">{screen ? "Stop sharing" : "Share screen"}</button></div>
    </section>
      <aside className="classroom-side-panel border-l border-white/10 bg-[#0f172a]">
        <div className="classroom-video-stack">
          
          <div className="classroom-video">
            <span className="classroom-video-name">{isTeacher ? localVideoName : remoteVideoName}</span>
            <div id="local-video" className="absolute inset-0" />
            <div className="classroom-video-controls-left">{isTeacher && videoControl("mic", mic, "Teacher microphone")}</div>
            {isTeacher && <div className="classroom-video-controls-right">{videoControl("camera", camera, "Teacher camera")}{videoControl("screen", screen, "Teacher screen share")}</div>}
          </div>
          <div className="classroom-video">
            <span className="classroom-video-name">{isTeacher ? remoteVideoName : localVideoName}</span>
            <div id="remote-video" className="absolute inset-0" />
            {!isTeacher && (
              <>
                <div className="classroom-video-controls-left">{videoControl("mic", mic, "Student microphone")}</div>
                <div className="classroom-video-controls-right">{videoControl("camera", camera, "Student camera")}{videoControl("screen", screen, "Student screen share")}</div>
              </>
            )}
            {isTeacher && (
              <div className="classroom-student-permission-indicators">
                <span className={permissions.mic ? "allowed" : "blocked"}>🎙</span>
                <span className={permissions.camera ? "allowed" : "blocked"}>▣</span>
              </div>
            )}
          </div>
          <div>
            <div id="remote-audio" className="hidden" />
            <div id="local-audio" className="hidden" />
          </div>
        </div>
        {isTeacher && showPermissions && (
          <div className="classroom-permissions-popover">
            <div className="text-xs font-semibold mb-2">Student permissions</div>
            <div className="grid grid-cols-2 gap-1.5">
              {[["annotate", "Annotate"]].map(([key, label]) => (
                <button key={key} onClick={() => setPermission(key, !permissions[key])} className={`px-2 py-2 rounded text-[10px] ${permissions[key] ? "bg-emerald-600/80" : "bg-white/5"}`}>
                  {permissions[key] ? "✓ " : "✕ "}{label}
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="classroom-chat">
          <div className="classroom-chat-messages">
            {chat.length === 0 && <div className="h-full grid place-items-center text-xs text-slate-600">No messages yet</div>}
            {chat.map((item, i) => (
              <div key={i} className={`flex mb-2 ${item.mine ? "justify-end" : "justify-start"}`}>
                <div className={`max-w-[88%] rounded-2xl px-3 py-2 text-xs ${item.mine ? "bg-red-600" : "bg-white/10"}`}>
                  {item.file_url && isChatImage(item.file_name) ? (
                    <button type="button" onClick={() => { setChatImagePreview({ url: item.file_url, name: item.file_name || "Shared image" }); setChatImageZoom(1); }} className="block max-w-full text-left" aria-label={`Preview ${item.file_name || "shared image"}`}>
                      <img src={item.file_url} alt={item.file_name || "Image shared in chat"} loading="lazy" className="block max-w-full max-h-48 rounded-lg object-contain cursor-zoom-in" />
                      <span className="mt-1 block text-[10px] underline">Click to enlarge</span>
                    </button>
                  ) : item.file_url ? <a href={item.file_url} target="_blank" rel="noreferrer" className="underline">{item.file_name || "Open file"}</a> : item.text}
                </div>
              </div>
            ))}
            {chatUpload && (
              <div className="mb-2 flex justify-end" role="status" aria-live="polite">
                <div className="max-w-[88%] rounded-2xl bg-white/10 px-3 py-2 text-xs">
                  <div className="flex items-center gap-2"><span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                    <span>{chatUpload.isImage ? "Uploading image" : "Uploading file"}…</span><span>{chatUpload.progress}%</span>
                  </div>
                  <div className="mt-2 h-1.5 w-44 max-w-full overflow-hidden rounded-full bg-white/15"><div className="h-full rounded-full bg-red-400 transition-[width]" style={{ width: `${chatUpload.progress}%` }} /></div>
                  <div className="mt-1 max-w-44 truncate text-[10px] text-white/70">{chatUpload.name}</div>
                </div>
              </div>
            )}
          </div>
          <form onSubmit={sendMessage} className="classroom-chat-form p-2 border-t border-white/10 flex gap-2">
            <label className="h-9 w-9 grid place-items-center bg-white/5 rounded cursor-pointer">
              ＋
              <input hidden type="file" onChange={(e) => { uploadChatFile(e.target.files?.[0]); e.target.value = ""; }} />
            </label>
            <input value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Message…" className="flex-1 h-9 bg-white/5 rounded px-3 text-xs" />
            <button className="h-9 px-3 bg-red-600 rounded text-xs">Send</button>
          </form>
        </div>
      </aside>
      </main>
      {chatImagePreview && <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/85 p-4" role="dialog" aria-modal="true" aria-label="Image preview" onClick={() => setChatImagePreview(null)}><div className="flex max-h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-white/15 bg-[#111827] shadow-2xl" onClick={(event) => event.stopPropagation()}><div className="flex items-center gap-2 border-b border-white/10 px-3 py-2 text-white"><div className="min-w-0 flex-1 truncate text-sm font-medium">{chatImagePreview.name}</div><button type="button" onClick={() => setChatImageZoom((zoom) => Math.min(3, Math.round((zoom + 0.25) * 100) / 100))} disabled={chatImageZoom >= 3} className="rounded-lg bg-white/10 px-3 py-2 text-sm disabled:opacity-40" aria-label="Zoom in" title="Zoom in">＋</button><button type="button" onClick={() => setChatImageZoom((zoom) => Math.max(0.5, Math.round((zoom - 0.25) * 100) / 100))} disabled={chatImageZoom <= 0.5} className="rounded-lg bg-white/10 px-3 py-2 text-sm disabled:opacity-40" aria-label="Zoom out" title="Zoom out">−</button><span className="w-12 text-center text-xs text-white/70">{Math.round(chatImageZoom * 100)}%</span><button type="button" onClick={() => setChatImagePreview(null)} className="rounded-lg bg-red-600 px-3 py-2 text-sm font-semibold hover:bg-red-500" aria-label="Close image preview">Close ✕</button></div><div className="min-h-0 flex-1 overflow-auto p-3 text-center"><img src={chatImagePreview.url} alt={chatImagePreview.name} draggable="false" className="mx-auto max-h-[78vh] max-w-full origin-center object-contain" style={{ transform: `scale(${chatImageZoom})`, transition: "transform 150ms ease" }} /></div></div></div>}
      {textModal && <div className="fixed inset-0 z-[150] grid place-items-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-labelledby="whiteboard-text-title"><div className="w-full max-w-md rounded-2xl border border-white/10 bg-[#111827] p-5 shadow-2xl" onPointerDown={(event) => event.stopPropagation()}><div id="whiteboard-text-title" className="text-lg font-semibold">{textModal.strokeId ? "Edit whiteboard text" : "Add whiteboard text"}</div><textarea autoFocus value={textDraft} onChange={(event) => setTextDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape") { setTextModal(null); setTextDraft(""); } }} placeholder="Enter text…" rows={4} className="mt-4 w-full resize-y rounded-lg border border-white/10 bg-[#0b1020] p-3 text-sm text-white outline-none focus:border-red-500" /><div className="mt-4 flex justify-end gap-2"><button type="button" onClick={() => { setTextModal(null); setTextDraft(""); redraw(); }} className="rounded-lg bg-white/10 px-4 py-2 text-sm">Cancel</button><button type="button" onClick={saveTextModal} className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold hover:bg-red-500">Done</button></div></div></div>}
      {notice && <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 bg-black/80 px-4 py-2 rounded-xl text-xs">{notice}</div>}
      {ending && <div className="fixed inset-0 z-[100] grid place-items-center bg-black/80"><div className="bg-[#111827] rounded-2xl p-8 text-center"><div className="text-lg font-semibold">Class ended</div>{notesUrl && <a href={notesUrl} target="_blank" rel="noreferrer" className="text-red-400 text-sm underline mt-2 inline-block">Download notes</a>}</div></div>}
      {confirmEnd && <div className="fixed inset-0 z-[130] grid place-items-center bg-black/75 p-4" role="dialog" aria-modal="true" aria-labelledby="confirm-end-title"><div className="w-full max-w-md rounded-2xl border border-white/10 bg-[#111827] p-6 text-white shadow-2xl"><div id="confirm-end-title" className="text-lg font-semibold">End this class?</div><p className="mt-2 text-sm text-slate-300">Are you sure you want to end the class for both you and the student? The class review will be shown after the session ends.</p><div className="mt-5 flex justify-end gap-2"><button type="button" onClick={() => setConfirmEnd(false)} className="rounded-lg bg-white/10 px-4 py-2 text-sm">No, continue class</button><button type="button" onClick={endClass} disabled={ending} className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold disabled:opacity-50">{ending ? "Ending…" : "Yes, end class"}</button></div></div></div>}
      {showNoShowPrompt && isTeacher && <div className="fixed inset-0 z-[130] grid place-items-center bg-black/75 p-4" role="dialog" aria-modal="true" aria-labelledby="student-no-show-title"><div className="w-full max-w-md rounded-2xl border border-white/10 bg-[#111827] p-6 text-white shadow-2xl"><div id="student-no-show-title" className="text-lg font-semibold">Student did not join</div><p className="mt-2 text-sm text-slate-300">The student has not joined within 15 minutes. End this session as a no-show? If you confirm, one class will be deducted from the student's package and this session will not count as a completed teacher class.</p><div className="mt-5 flex justify-end gap-2"><button type="button" onClick={() => { if (send({ type: "no_show_decision", accepted: false })) setShowNoShowPrompt(false); }} className="rounded-lg bg-white/10 px-4 py-2 text-sm">No, continue</button><button type="button" onClick={() => { if (send({ type: "no_show_decision", accepted: true })) { setShowNoShowPrompt(false); setNotice("Recording student no-show…"); } else setNotice("Connection is reconnecting. Please try again."); }} className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold">Yes, end class</button></div></div></div>}
      <ClassReviewModal sessionId={sessionId} open={showReview} onClose={() => navigate("/dashboard")} />
  </div>;
}
