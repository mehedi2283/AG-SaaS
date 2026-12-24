const paths = {
  overview: "M3 10 12 3l9 7v10h-6v-7H9v7H3z",
  supplier: "M5 21V3h14v18H5ZM9 7h1m4 0h1M9 11h1m4 0h1M9 15h1m4 0h1m-4 6v-3h2v3",
  search: "M17.5 10.5a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5L21 21",
  buyers: "M12 7.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0ZM2 20v-1a5 5 0 0 1 5-5h3a5 5 0 0 1 5 5v1m0-16a3.5 3.5 0 0 1 0 7m2.5 3A5 5 0 0 1 22 19v1",
  campaign: "M21.5 2.5 2 10l8 4 4 8 7.5-19.5ZM10 14l11.5-11.5",
  inbox: "M3 14 5.5 4h13L21 14v6H3v-6Zm0 0h5l1.5 3h5l1.5-3h5",
  sparkles: "m10 4 2.45 6.55L19 13l-6.55 2.45L10 22l-2.45-6.55L1 13l6.55-2.45L10 4ZM19 2v6m-3-3h6",
  reports: "M3 3v18h18M8 16v-6m5 6V5m5 11v-4",
  plug: "m9 15-5 5M8 7l9 9m-8-8-3 3a5 5 0 0 0 7 7l3-3m0-6 4-4m-7 1 3-3m2 8 3-3",
  settings: "M9 3h6l1 2 2 1 2 .2 2 4.4-1.5 1.5v1.8l1 1.6-2.6 4-2.5-.4-1.6 1-1 1.9H9l-1-2-2-1-2 .2-2-4.4 1.5-1.5v-2l-1-1.6 2.6-4 2.5.4 1.4-1L9 3Zm6.4 9.5a3.4 3.4 0 1 1-6.8 0 3.4 3.4 0 0 1 6.8 0Z",
  shield: "M12 2 3.5 5v6c0 5 4 9 8.5 11 4.5-2 8.5-6 8.5-11V5L12 2ZM8 12l3 3 5-6",
  bell: "M5.5 10a6.5 6.5 0 0 1 13 0c0 3.5 1 5 2.5 7H3c1.5-2 2.5-3.5 2.5-7ZM10 20a2.5 2.5 0 0 0 4 0M12 2v1.5",
  menu: "M3 5h18M3 12h18M3 19h18",
  close: "M5 5l14 14M5 19 19 5",
  next: "m9 5 7 7-7 7",
  down: "m5 9 7 7 7-7",
  plus: "M12 4v16M4 12h16",
  arrow: "M4 12h16m-7-7 7 7-7 7",
  signOut: "M10 4H4v16h6M9 12h12m-5-5 5 5-5 5",
  target: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Zm-4 0a6 6 0 1 1-12 0 6 6 0 0 1 12 0Zm-4 0a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z",
  refresh: "M20 9a8.5 8.5 0 0 0-15-2L3 10M3 4v6h6m-5 5a8.5 8.5 0 0 0 15 2l2-3m0 6v-6h-6",
  calendar: "M3 5h18v16H3zM7 3v4m10-4v4M3 10h18M8 15l3 3 5-5",
  check: "M4 12l5 5L20 6",
  help: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM9 9a3 3 0 1 1 4.5 2.6C12 12.5 12 13 12 14m0 3v.1",
};

export type IconName = keyof typeof paths;

export function Icon({ name, size = 17 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  );
}
