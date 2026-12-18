const flagUrls = import.meta.glob<string>('../../assets/flags/*.svg', {
  eager: true,
  import: 'default',
  query: '?url&no-inline',
});

export function FlagIcon({ code }: { code: string }) {
  const normalized = code.trim().toLowerCase();
  const regionCode = normalized === 'uk' ? 'gb' : normalized;
  const flagUrl = flagUrls[`../../assets/flags/${regionCode}.svg`];

  if (flagUrl) {
    return <img className="flag" src={flagUrl} alt="" aria-hidden="true" />;
  }

  return (
    <svg viewBox="0 0 28 20" className="flag" aria-hidden="true" focusable="false">
      <rect width="28" height="20" fill="#e7edf8" />
      <circle cx="14" cy="10" r="5" fill="none" stroke="#6e87b5" strokeWidth="1.4" />
      <path d="M9 10h10M14 5c2.4 2.8 2.4 7.2 0 10M14 5c-2.4 2.8-2.4 7.2 0 10" fill="none" stroke="#6e87b5" strokeWidth="1.2" />
    </svg>
  );
}
