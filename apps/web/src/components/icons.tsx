const P = (d: string) => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d={d} />
  </svg>
);

export const Icons = {
  cursor: P('M5 3l14 8-6 1.5L10 19z'),
  trend: P('M4 19L20 5M4 19h0M20 5h0'),
  ray: P('M4 18L14 9 21 3'),
  extended: P('M2 21L22 3'),
  hline: P('M3 12h18'),
  hray: P('M7 12h14M7 10v4'),
  vline: P('M12 3v18'),
  rect: P('M4 6h16v12H4z'),
  channel: P('M3 16L17 6M7 20L21 10'),
  fib: P('M4 5h16M4 9h16M4 13h16M4 19h16'),
  fibext: P('M4 19L10 7 15 13M4 5h16M4 11h16'),
  long: P('M4 4h16v8H4zM4 12h16v6H4z'),
  short: P('M4 6h16v6H4zM4 12h16v8H4z'),
  text: P('M5 6h14M12 6v13'),
  measure: P('M4 20L20 4M7 17l2 2M11 13l2 2M15 9l2 2'),
  eraser: P('M15 4l5 5-9 9H6l-3-3zM9 18h11'),
  magnet: P('M6 3v8a6 6 0 0012 0V3h-4v8a2 2 0 01-4 0V3z'),
  trash: P('M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13'),
  undo: P('M9 14L4 9l5-5M4 9h11a5 5 0 010 10h-3'),
  sun: P('M12 4V2M12 22v-2M4 12H2M22 12h-2M5.6 5.6L4.2 4.2M19.8 19.8l-1.4-1.4M5.6 18.4l-1.4 1.4M19.8 4.2l-1.4 1.4M12 8a4 4 0 100 8 4 4 0 000-8z'),
  moon: P('M20 14A8 8 0 1110 4a6 6 0 0010 10z'),
  replay: P('M4 5v14M8 12l11-7v14z'),
  layout1: P('M4 4h16v16H4z'),
  layout2: P('M4 4h7v16H4zM13 4h7v16h-7z'),
  layout4: P('M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z'),
  sessions: P('M3 20h4M9 20h4M15 20h6M3 4h18'),
  chevronUp: P('M6 15l6-6 6 6'),
  chevronDown: P('M6 9l6 6 6-6'),
  maximize: P('M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5'),
  search: P('M11 4a7 7 0 100 14 7 7 0 000-14zM20 20l-4-4'),
  plus: P('M12 5v14M5 12h14'),
  close: P('M6 6l12 12M18 6L6 18'),
  play: P('M7 4l13 8-13 8z'),
  pause: P('M7 4v16M17 4v16'),
  step: P('M6 4l10 8-10 8zM18 4v16'),
  stepMany: P('M3 5l8 7-8 7zM11 5l8 7-8 7zM21 5v14'),
  stop: P('M6 6h12v12H6z'),
  camera: P('M4 8h3l2-3h6l2 3h3v11H4zM12 11a3 3 0 100 6 3 3 0 000-6z'),
  indicators: P('M3 17l5-6 4 4 8-10M3 21h18'),
  bell: P('M6 16V11a6 6 0 0112 0v5l2 2H4zM10 21h4'),
};

export type IconName = keyof typeof Icons;
