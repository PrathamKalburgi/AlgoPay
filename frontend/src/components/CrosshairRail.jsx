import { useEffect, useRef } from "react";

/**
 * 5-crosshair architectural hairline rail (+  +  +  +  +) with subtle
 * scroll-linked rotation disabled automatically under prefers-reduced-motion.
 */
export default function CrosshairRail({ label = "", className = "", style }) {
  const railRef = useRef(null);

  useEffect(() => {
    const el = railRef.current;
    if (!el || typeof window === "undefined") return;

    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (mq.matches) {
      el.style.setProperty("--cross-rot", "0deg");
      return;
    }

    let rafId = 0;
    const updateRotation = () => {
      rafId = 0;
      const deg = (window.scrollY * 0.08) % 90;
      el.style.setProperty("--cross-rot", `${deg.toFixed(1)}deg`);
    };

    const onScroll = () => {
      if (!rafId) rafId = window.requestAnimationFrame(updateRotation);
    };

    updateRotation();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, []);

  return (
    <div
      ref={railRef}
      className={`crosshair-rail ${className}`.trim()}
      aria-hidden={label ? undefined : "true"}
      style={style}
    >
      <span className="crosshair-mark" aria-hidden="true" />
      <span className="crosshair-mark" aria-hidden="true" />
      {label ? (
        <span className="crosshair-rail__label">{label}</span>
      ) : (
        <span className="crosshair-mark" aria-hidden="true" />
      )}
      <span className="crosshair-mark" aria-hidden="true" />
      <span className="crosshair-mark" aria-hidden="true" />
    </div>
  );
}
