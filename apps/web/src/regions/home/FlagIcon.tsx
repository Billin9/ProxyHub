/** 地区旗帜图标（按 ISO 3166-1 alpha-2 小写代码），样式与草图一致。 */
export function FlagIcon({ code }: { code: string }) {
  if (code === 'jp') {
    return (
      <svg viewBox="0 0 28 20" className="flag" aria-hidden="true" focusable="false">
        <rect width="28" height="20" fill="white" />
        <circle cx="14" cy="10" r="6" fill="#c41d40" />
      </svg>
    );
  }
  if (code === 'sg') {
    return (
      <svg viewBox="0 0 28 20" className="flag" aria-hidden="true" focusable="false">
        <path fill="white" d="M0 0h28v20H0z" />
        <path fill="#e93346" d="M0 0h28v10H0z" />
        <path fill="white" d="M8 1.1a4 4 0 1 0 0 7.8 4.15 4.15 0 0 1 0-7.8" />
        <g fill="white">
          <path
            transform="translate(8.2 2.7)"
            d="M0-1 .23-.3 1-.3 .4.13 .61.85 0 .4-.61.85-.4.13-1-.3-.23-.3Z"
          />
          <path
            transform="translate(6 4.4)"
            d="M0-1 .23-.3 1-.3 .4.13 .61.85 0 .4-.61.85-.4.13-1-.3-.23-.3Z"
          />
          <path
            transform="translate(10.4 4.4)"
            d="M0-1 .23-.3 1-.3 .4.13 .61.85 0 .4-.61.85-.4.13-1-.3-.23-.3Z"
          />
          <path
            transform="translate(6.9 6.9)"
            d="M0-1 .23-.3 1-.3 .4.13 .61.85 0 .4-.61.85-.4.13-1-.3-.23-.3Z"
          />
          <path
            transform="translate(9.5 6.9)"
            d="M0-1 .23-.3 1-.3 .4.13 .61.85 0 .4-.61.85-.4.13-1-.3-.23-.3Z"
          />
        </g>
      </svg>
    );
  }
  if (code === 'us') {
    return (
      <svg viewBox="0 0 28 20" className="flag" aria-hidden="true" focusable="false">
        <rect width="28" height="20" fill="#fff" />
        <path
          stroke="#be3046"
          strokeWidth="1.55"
          strokeLinecap="butt"
          d="M0 0.77h28M0 3.85h28M0 6.93h28M0 10.01h28M0 13.09h28M0 16.17h28M0 19.25h28"
        />
        <rect width="12" height="10.77" fill="#294779" />
        <path
          stroke="white"
          strokeWidth=".77"
          strokeDasharray=".04 1.96"
          d="M1 1.3h11M2 2.3h9M1 3.3h11M2 4.3h9M1 5.3h11M2 6.3h9M1 7.3h11M2 8.3h9M1 9.3h11"
        />
      </svg>
    );
  }
  if (code === 'de') {
    return (
      <svg viewBox="0 0 28 20" className="flag" aria-hidden="true" focusable="false">
        <path fill="#23252d" d="M0 0h28v7H0z" />
        <path fill="#e33642" d="M0 6.7h28v7H0z" />
        <path fill="#ffc23e" d="M0 13.3h28v7H0z" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 28 20" className="flag" aria-hidden="true" focusable="false">
      <rect width="28" height="20" fill="#e7edf8" />
      <circle cx="14" cy="10" r="5" fill="none" stroke="#6e87b5" strokeWidth="1.4" />
      <path d="M9 10h10M14 5c2.4 2.8 2.4 7.2 0 10M14 5c-2.4 2.8-2.4 7.2 0 10" fill="none" stroke="#6e87b5" strokeWidth="1.2" />
    </svg>
  );
}
