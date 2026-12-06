import { useEffect, useRef } from "react";

export function Spinner({ small = false }: { small?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (document.hidden || now - last < 33) return;
      last = now;
      if (ref.current) ref.current.style.transform = `rotate(${((now / 1000) % 1) * 360}deg)`;
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
  return <div ref={ref} className={small ? "spinner spinner--sm" : "spinner"} />;
}
