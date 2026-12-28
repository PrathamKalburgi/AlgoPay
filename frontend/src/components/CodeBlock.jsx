import { useState, useRef, useEffect, useId } from "react";

/**
 * Accessible dark-slate code block supporting single snippet or tabbed snippets.
 */
export default function CodeBlock({ filename, code, tabs }) {
  const [activeIdx, setActiveIdx] = useState(0);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);
  const tabBaseId = useId();

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const hasTabs = Array.isArray(tabs) && tabs.length > 0;
  const activeCode = hasTabs ? tabs[activeIdx]?.code ?? "" : code ?? "";

  const handleCopy = () => {
    if (!navigator.clipboard) return;
    navigator.clipboard.writeText(activeCode).then(() => {
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1600);
    }).catch(() => {});
  };

  const onTabKeyDown = (e, idx) => {
    if (!hasTabs) return;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      setActiveIdx((idx + 1) % tabs.length);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      setActiveIdx((idx - 1 + tabs.length) % tabs.length);
    }
  };

  return (
    <div className="ap-code-wrap">
      <div className="ap-code-head">
        {hasTabs ? (
          <div className="ap-code-tabs" role="tablist" aria-label="Code examples">
            {tabs.map((t, i) => (
              <button
                key={t.id || t.label}
                id={`${tabBaseId}-tab-${i}`}
                type="button"
                role="tab"
                className="ap-code-tab"
                aria-selected={i === activeIdx}
                aria-controls={`${tabBaseId}-panel`}
                tabIndex={i === activeIdx ? 0 : -1}
                onClick={() => setActiveIdx(i)}
                onKeyDown={(e) => onTabKeyDown(e, i)}
              >
                {t.label}
              </button>
            ))}
          </div>
        ) : (
          <span className="ap-code-file">{filename || "code"}</span>
        )}
        <button type="button" className="ap-code-copy" onClick={handleCopy}>
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre
        id={hasTabs ? `${tabBaseId}-panel` : undefined}
        role={hasTabs ? "tabpanel" : undefined}
        aria-labelledby={hasTabs ? `${tabBaseId}-tab-${activeIdx}` : undefined}
        className="ap-code-pre"
      >
        <code>{activeCode}</code>
      </pre>
    </div>
  );
}
