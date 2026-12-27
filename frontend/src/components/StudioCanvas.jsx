import { useEffect, useRef } from "react";

const CROSS_NODES = [
  { x: -1.35, y: -0.55, z: -0.6, s: 0.42, c: "#1a2ffb" },
  { x: 1.28, y: 0.52, z: -0.4, s: 0.36, c: "#00d9e8" },
  { x: 0.0, y: 0.0, z: 0.0, s: 0.72, c: "#ffffff" },
  { x: -0.62, y: 0.85, z: 0.55, s: 0.28, c: "#00d9e8" },
  { x: 0.76, y: -0.78, z: 0.48, s: 0.32, c: "#8832f7" },
  { x: 0.25, y: 0.15, z: -1.1, s: 0.26, c: "#1a2ffb" },
  { x: -0.95, y: 0.12, z: 0.85, s: 0.24, c: "#ffffff" },
  { x: 1.05, y: -0.1, z: 0.9, s: 0.22, c: "#1a2ffb" },
];

const LATTICE_EDGES = [
  [0, 2], [1, 2], [3, 2], [4, 2], [5, 2],
  [0, 3], [1, 4], [5, 0], [5, 1], [6, 3],
  [6, 0], [7, 1], [7, 4], [6, 7],
];

function project3D(p, rx, ry, w, h, scale) {
  const cosY = Math.cos(ry);
  const sinY = Math.sin(ry);
  const cosX = Math.cos(rx);
  const sinX = Math.sin(rx);

  const x1 = p.x * cosY - p.z * sinY;
  const z1 = p.x * sinY + p.z * cosY;
  const y2 = p.y * cosX - z1 * sinX;
  const z2 = p.y * sinX + z1 * cosX;

  const persp = 4.2 / (4.2 + z2);
  return {
    x: w * 0.5 + x1 * scale * persp,
    y: h * 0.5 + y2 * scale * persp,
    z: z2,
    persp,
  };
}

function drawCross(ctx, x, y, size, angle, color, alpha) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.strokeStyle = color;
  ctx.globalAlpha = alpha;
  ctx.lineWidth = Math.max(1.5, size * 0.22);
  ctx.lineCap = "round";

  ctx.beginPath();
  ctx.moveTo(-size, 0);
  ctx.lineTo(size, 0);
  ctx.moveTo(0, -size);
  ctx.lineTo(0, size);
  ctx.stroke();

  ctx.lineWidth = Math.max(1, size * 0.08);
  ctx.beginPath();
  ctx.arc(0, 0, size * 0.34, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

function renderLattice(ctx, w, h, t, pointerX, pointerY, intensity) {
  ctx.clearRect(0, 0, w, h);

  // Subtle architectural radial depth inside dark canvas (crisp cobalt core, zero neon haze)
  const bg = ctx.createRadialGradient(w * 0.52, h * 0.48, 0, w * 0.52, h * 0.48, Math.max(w, h) * 0.65);
  bg.addColorStop(0, `rgba(26, 47, 251, ${(0.22 * intensity).toFixed(3)})`);
  bg.addColorStop(0.55, `rgba(7, 27, 223, ${(0.06 * intensity).toFixed(3)})`);
  bg.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  // Subtle background crosshair grid
  const step = Math.max(64, Math.floor(Math.min(w, h) / 6));
  ctx.strokeStyle = "rgba(255, 255, 255, 0.06)";
  ctx.lineWidth = 1;
  for (let gx = step; gx < w; gx += step) {
    for (let gy = step; gy < h; gy += step) {
      ctx.beginPath();
      ctx.moveTo(gx - 3, gy);
      ctx.lineTo(gx + 3, gy);
      ctx.moveTo(gx, gy - 3);
      ctx.lineTo(gx, gy + 3);
      ctx.stroke();
    }
  }

  const rx = 0.28 + Math.sin(t * 0.32) * 0.22 + pointerY * 0.28;
  const ry = t * 0.35 + pointerX * 0.42;
  const scale = Math.min(w, h) * 0.28;

  const projected = CROSS_NODES.map((node, i) => ({
    ...node,
    idx: i,
    ...project3D(node, rx, ry, w, h, scale),
  }));

  // Draw wireframe lattice edges
  for (const [a, b] of LATTICE_EDGES) {
    const p1 = projected[a];
    const p2 = projected[b];
    const grad = ctx.createLinearGradient(p1.x, p1.y, p2.x, p2.y);
    grad.addColorStop(0, p1.c);
    grad.addColorStop(1, p2.c);
    ctx.save();
    ctx.strokeStyle = grad;
    ctx.globalAlpha = 0.32 * intensity * Math.min(p1.persp, p2.persp);
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(p2.x, p2.y);
    ctx.stroke();
    ctx.restore();
  }

  // Orbiting geometric ring around the core
  ctx.save();
  ctx.translate(w * 0.5, h * 0.5);
  ctx.rotate(t * 0.14 + pointerX * 0.2);
  ctx.scale(1, 0.42 + Math.sin(t * 0.25) * 0.08);
  ctx.strokeStyle = "rgba(0, 217, 232, 0.35)";
  ctx.globalAlpha = 0.55 * intensity;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(0, 0, scale * 1.48, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  // Sort back-to-front by z
  projected.sort((a, b) => b.z - a.z);
  for (const p of projected) {
    const radius = p.s * scale * 0.24 * p.persp;
    const alpha = Math.min(1, Math.max(0.28, (p.persp - 0.5) * 1.1)) * intensity;
    drawCross(ctx, p.x, p.y, radius, t * 0.45 + p.idx * 0.65, p.c, alpha);
  }
}

function renderRibbon(ctx, w, h, t) {
  ctx.clearRect(0, 0, w, h);

  const ribbons = [
    { offset: 0, width: Math.max(22, h * 0.085), alpha: 0.22, speed: 0.32 },
    { offset: 0.4, width: Math.max(12, h * 0.04), alpha: 0.34, speed: 0.45 },
    { offset: 0.9, width: Math.max(2, h * 0.008), alpha: 0.5, speed: 0.6 },
  ];

  const grad = ctx.createLinearGradient(0, h * 0.2, w, h * 0.8);
  grad.addColorStop(0, "#00d9e8");
  grad.addColorStop(0.45, "#1a2ffb");
  grad.addColorStop(1, "#071bdf");

  for (const r of ribbons) {
    ctx.save();
    ctx.strokeStyle = grad;
    ctx.globalAlpha = r.alpha;
    ctx.lineWidth = r.width;
    ctx.lineCap = "round";
    ctx.beginPath();

    const segments = 64;
    for (let i = 0; i <= segments; i += 1) {
      const u = i / segments;
      const x = u * (w + 120) - 60;
      const y =
        h * 0.52 +
        Math.sin(u * Math.PI * 1.65 + t * r.speed + r.offset) * h * 0.22 +
        Math.cos(u * Math.PI * 0.85 - t * 0.22) * h * 0.08;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();
  }
}

/**
 * Lightweight DPR-aware 2D <canvas> delivering Lusion's rotating geometric
 * cross-lattice and sweeping cobalt/cyan ribbon without Three.js/WebGL bloat.
 * Automatically pauses when tab is hidden, offscreen, or prefers-reduced-motion.
 */
export default function StudioCanvas({
  variant = "lattice",
  intensity = 1,
  className = "",
  style,
}) {
  const canvasRef = useRef(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof window === "undefined") return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    let width = 300;
    let height = 200;
    let pointerX = 0;
    let pointerY = 0;
    let targetX = 0;
    let targetY = 0;
    let rafId = 0;
    let inView = true;
    let lastTime = 0;
    let elapsed = 0.7;

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      width = Math.max(1, Math.round(rect.width));
      height = Math.max(1, Math.round(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawFrame();
    };

    const drawFrame = () => {
      if (variant === "ribbon") renderRibbon(ctx, width, height, elapsed);
      else renderLattice(ctx, width, height, elapsed, pointerX, pointerY, intensity);
    };

    const shouldAnimate = () => !mq.matches && !document.hidden && inView;

    const tick = (now) => {
      rafId = 0;
      if (!shouldAnimate()) return;
      if (lastTime) {
        elapsed += Math.min(0.05, (now - lastTime) / 1000);
      }
      lastTime = now;
      pointerX += (targetX - pointerX) * 0.06;
      pointerY += (targetY - pointerY) * 0.06;
      drawFrame();
      rafId = window.requestAnimationFrame(tick);
    };

    const startIfReady = () => {
      if (shouldAnimate() && !rafId) {
        lastTime = 0;
        rafId = window.requestAnimationFrame(tick);
      } else if (!shouldAnimate() && rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const onPointerMove = (e) => {
      if (mq.matches) return;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      const ny = ((e.clientY - rect.top) / rect.height) * 2 - 1;
      targetX = Math.max(-1, Math.min(1, nx));
      targetY = Math.max(-1, Math.min(1, ny));
    };

    const onPointerLeave = () => {
      targetX = 0;
      targetY = 0;
    };

    const ro = new ResizeObserver(resize);
    ro.observe(canvas);

    const io = new IntersectionObserver(
      (entries) => {
        inView = entries.some((entry) => entry.isIntersecting);
        startIfReady();
      },
      { threshold: 0.01 },
    );
    io.observe(canvas);

    const onVisibility = () => startIfReady();
    const onMotionChange = () => {
      if (mq.matches) {
        if (rafId) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
        pointerX = 0;
        pointerY = 0;
        drawFrame();
      } else {
        startIfReady();
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    mq.addEventListener?.("change", onMotionChange);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerleave", onPointerLeave);

    resize();
    startIfReady();

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      ro.disconnect();
      io.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      mq.removeEventListener?.("change", onMotionChange);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerleave", onPointerLeave);
    };
  }, [variant, intensity]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={className}
      style={{
        display: "block",
        width: "100%",
        height: "100%",
        ...style,
      }}
    />
  );
}
