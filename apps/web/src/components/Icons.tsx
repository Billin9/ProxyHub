import type { SVGProps } from 'react';

type IconProps = Omit<SVGProps<SVGSVGElement>, 'viewBox'>;

function baseProps({ className, ...rest }: IconProps): SVGProps<SVGSVGElement> {
  return {
    viewBox: '0 0 24 24',
    className: className ? `icon ${className}` : 'icon',
    'aria-hidden': true,
    focusable: false,
    ...rest,
  };
}

export function LinkIcon(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M10 13a5 5 0 0 0 7.6.5l3-3a5 5 0 1 0-7.1-7l-1.7 1.7M14 11a5 5 0 0 0-7.6-.5l-3 3a5 5 0 0 0 7.1 7l1.6-1.6" />
    </svg>
  );
}

export function LayersIcon(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5" />
    </svg>
  );
}

export function DocIcon(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M6 3h8l5 5v13H6zM14 3v6h5M9 13h7M9 17h5" />
    </svg>
  );
}

export function LogoutIcon(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5m5-13 5 5-5 5M9 12h11" />
    </svg>
  );
}

export function KeyIcon(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <circle cx="8" cy="15" r="4" />
      <path d="m11 12 8-8M16 7l3 3M13 10l2 2" />
    </svg>
  );
}

export function CopyIcon(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <rect x="8" y="8" width="12" height="13" rx="2.5" />
      <path d="M15 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2" />
    </svg>
  );
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

export function ChevronRightIcon(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

export function ChevronLeftIcon(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="m15 6-6 6 6 6" />
    </svg>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M5 12h14M12 5v14" />
    </svg>
  );
}

export function RefreshIcon(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M20 5v5h-5M4 19v-5h5M20 10a8.2 8.2 0 0 0-15-3m-1 7a8.2 8.2 0 0 0 15 3" />
    </svg>
  );
}

export function RocketIcon(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <path d="M9 15c1-5 6-13 13-13 0 7-7 12-13 13Zm1-6-5 .7L2 13l6 1m7 0-.7 5-3.3 3-1-6M6 16c-3.5.3-3 5-3 5s4.7.2 5-3" />
      <circle cx="16.5" cy="7.5" r="1.3" />
    </svg>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <circle cx="10" cy="10" r="6.5" />
      <path d="m15 15 6 6M7.5 10h5" />
    </svg>
  );
}

export function MoreIcon(props: IconProps) {
  return (
    <svg {...baseProps(props)}>
      <circle cx="4" cy="12" r="1" />
      <circle cx="12" cy="12" r="1" />
      <circle cx="20" cy="12" r="1" />
    </svg>
  );
}

export function EyeIcon({ visible = false, ...props }: IconProps & { visible?: boolean }) {
  return (
    <svg {...baseProps(props)}>
      <path d="M2 12S5.5 5 12 5s10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
      <circle cx="12" cy="12" r="3" />
      {visible ? <path d="m3 3 18 18" /> : null}
    </svg>
  );
}

export function BrandMark({ className }: { className?: string }) {
  return (
    <span className={className ? `mark ${className}` : 'mark'} aria-hidden="true">
      <svg viewBox="0 0 28 28" strokeWidth="2.2" focusable="false">
        <circle cx="6.5" cy="7" r="3" />
        <circle cx="6.5" cy="21" r="3" />
        <circle cx="21" cy="14" r="3.5" />
        <path d="M9.5 7C16 7 12 14 17.5 14M9.5 21C16 21 12 14 17.5 14" />
      </svg>
    </span>
  );
}

export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <span className={compact ? 'brand brand-compact' : 'brand'}>
      <BrandMark />
      ProxyHub
    </span>
  );
}
