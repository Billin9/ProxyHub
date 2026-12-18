import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { FlagIcon } from '../src/regions/home/FlagIcon.tsx';

describe('地区旗帜', () => {
  it.each([
    ['gb', 'gb'], ['hk', 'hk'], ['de', 'de'], ['jp', 'jp'], ['sg', 'sg'], ['us', 'us'],
    [' UK ', 'gb'], [' HK ', 'hk'],
  ])('将 %s 渲染为本地 %s SVG', (code, asset) => {
    const { container } = render(<FlagIcon code={code} />);
    const flag = container.querySelector('img.flag');
    expect(flag).toHaveAttribute('src', expect.stringMatching(new RegExp(`^/(?!/).*/${asset}\\.svg(?:\\?.*)?$`)));
    expect(flag).toHaveAttribute('alt', '');
    expect(flag).toHaveAttribute('aria-hidden', 'true');
  });

  it.each(['zz', 'unknown', '', ' gb/hk '])('为无对应资源的代码 %j 显示地球图标', (code) => {
    const { container } = render(<FlagIcon code={code} />);
    expect(container.querySelector('svg.flag circle')).toBeInTheDocument();
    expect(container.querySelector('svg.flag')).toHaveAttribute('aria-hidden', 'true');
  });
});
