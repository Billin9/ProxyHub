import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FeedbackProvider } from '../src/components/Feedback.tsx';
import { HomeRegion } from '../src/regions/home/HomeRegion.tsx';
import { createMockHomeApi } from '../src/regions/home/mock.ts';
import { renderLoggedInApp } from './helpers.tsx';

beforeEach(() => window.sessionStorage.clear());

function noteByClass(className: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`.${className}`);
  if (!element) throw new Error(`未找到 .${className}`);
  return element;
}

async function chooseLimit(
  user: ReturnType<typeof import('@testing-library/user-event').default.setup>,
  current: number,
  optionName: string,
) {
  await user.click(screen.getByRole('button', { name: `每个地区最多 ${current} 个` }));
  const menu = await screen.findByRole('group', { name: '每个地区最多保留的出口数' });
  await user.click(within(menu).getByRole('button', { name: optionName }));
}

describe('首页上限与检测明细', () => {
  it('地区按全部合格节点最低延迟和地区码排序，切换上限后顺序不变', async () => {
    const api = createMockHomeApi();
    const user = userEvent.setup();
    const snapshot = await api.getSnapshot();
    const base = snapshot.regions[0]!;
    const node = base.nodes[0]!;
    const regions = [
      { code: 'de', name: '德国', latencies: [751, 800] },
      { code: 'us', name: '美国', latencies: [NaN, Infinity] },
      { code: 'sg', name: '新加坡', latencies: [] },
      { code: 'jp', name: '日本', latencies: [344, 360] },
      { code: 'gb', name: '英国', latencies: [877] },
      { code: 'hk', name: '中国香港', latencies: [NaN, 224] },
      { code: 'fr', name: '法国', latencies: [344] },
    ].map(({ code, name, latencies }) => ({
      ...base,
      regionCode: code,
      regionName: name,
      nodes: latencies.map((latencyMs, index) => ({ ...node, id: `${code}-${index}`, latencyMs })),
    }));
    Object.freeze(regions);
    vi.spyOn(api, 'getSnapshot').mockResolvedValue({ ...snapshot, regions });
    render(<FeedbackProvider><HomeRegion api={api} onOpenSources={() => {}} /></FeedbackProvider>);

    const regionNames = () => screen.getAllByRole('article').map((card) =>
      within(card).getByRole('heading').textContent?.trim().split(' ')[0],
    );
    const expected = ['中国香港', '法国', '日本', '德国', '英国', '新加坡', '美国'];
    await screen.findByRole('article', { name: /中国香港/ });
    expect(regionNames()).toEqual(expected);
    expect(within(screen.getByRole('table', { name: '日本入选节点' })).getAllByRole('cell', { name: / ms/ })
      .map((cell) => cell.textContent?.trim())).toEqual(['344 ms', '360 ms']);

    await chooseLimit(user, 5, '每个地区 1 个');
    expect(regionNames()).toEqual(expected);
    expect(within(screen.getByRole('table', { name: '中国香港入选节点' })).getAllByRole('row')).toHaveLength(2);
  });

  it('上限 1、5、10 分别入选 4、18、28 个，只更新偏好且不触发重新检测', async () => {
    const { api, user } = await renderLoggedInApp();
    const snapshotSpy = vi.spyOn(api.home, 'getSnapshot');
    const refreshSpy = vi.spyOn(api.home, 'requestRefresh');

    expect(screen.getByRole('heading', { name: /优选节点 18/ })).toBeInTheDocument();
    expect(screen.getAllByText('5 个出口')).toHaveLength(2);
    expect(screen.getAllByText('4 个出口')).toHaveLength(2);

    const jpFirstRow = within(screen.getByRole('table', { name: '日本入选节点' })).getAllByRole('row')[1]!;
    expect(within(jpFirstRow).getByText('192.0.••.18')).toBeInTheDocument();
    expect(within(jpFirstRow).getByText('ms')).toBeInTheDocument();
    const latencyCell = jpFirstRow.querySelector('td.node-latency');
    expect(latencyCell).toHaveTextContent('41 ms');

    await chooseLimit(user, 5, '每个地区 1 个');
    expect(screen.getByRole('heading', { name: /优选节点 4/ })).toBeInTheDocument();
    expect(screen.getAllByText('1 个出口')).toHaveLength(4);
    expect(snapshotSpy).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: /已检测 246 个节点/ }));
    let dialog = await screen.findByRole('dialog', { name: '订阅源检测概览' });
    expect(within(dialog).getByRole('button', { name: /常用线路.*最终合格 32/ })).toBeVisible();
    await user.keyboard('{Escape}');

    await chooseLimit(user, 1, '每个地区 10 个');
    expect(screen.getByRole('heading', { name: /优选节点 28/ })).toBeInTheDocument();
    expect(screen.getAllByText('10 个出口')).toHaveLength(2);
    expect(screen.getAllByText('4 个出口')).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: /已检测 246 个节点/ }));
    dialog = await screen.findByRole('dialog', { name: '订阅源检测概览' });
    expect(within(dialog).getByRole('button', { name: /常用线路.*最终合格 32/ })).toBeVisible();
    await user.keyboard('{Escape}');

    await chooseLimit(user, 10, '每个地区 5 个');
    expect(screen.getByRole('heading', { name: /优选节点 18/ })).toBeInTheDocument();

    await chooseLimit(user, 5, '自定义数量…');
    const input = screen.getByLabelText('每个地区最多保留');
    await user.clear(input);
    await user.type(input, '2');
    await user.click(screen.getByRole('button', { name: '应用' }));
    expect(screen.getByRole('heading', { name: /优选节点 8/ })).toBeInTheDocument();

    expect(snapshotSpy).not.toHaveBeenCalled();
    expect(refreshSpy).not.toHaveBeenCalled();
    expect(await api.home.getSnapshot()).toMatchObject({ limit: 2 });
  });

  it('调整首页上限只更新偏好并带入新建配置默认值，不影响已保存订阅', async () => {
    const { api, user } = await renderLoggedInApp();
    const created = await api.subscriptions.create(
      {
        name: '日常精简版',
        client: 'clash',
        template: { kind: 'stored', templateVersionId: 'tpl-clash-daily' },
        targetId: '主力线路',
        limit: 1,
      },
      'seed-home-preference',
    );
    await chooseLimit(user, 5, '每个地区 3 个');
    const stored = await api.subscriptions.list();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ id: created.id, limit: 1, link: created.link });
    expect(await api.home.getSnapshot()).toMatchObject({ limit: 3 });

    await user.click(screen.getByRole('button', { name: /配置订阅/ }));
    const dialog = await screen.findByRole('dialog', { name: /配置订阅/ });
    await within(dialog).findByText('日常精简版');
    await user.click(within(dialog).getByRole('button', { name: /新建订阅/ }));
    expect(
      await within(dialog).findByRole('button', { name: '每个地区最多 3 个' }),
    ).toBeInTheDocument();
  });

  it('默认收起超出上限的合格节点，调整上限后同步更新列表和数量', async () => {
    const { user } = await renderLoggedInApp();
    const jpCard = screen.getByRole('article', { name: /日本/ });
    const card = within(jpCard);
    const tableName = '日本超出地区上限节点';
    const summary = card.getByText('超出地区上限 20 个');
    const details = summary.closest('details');
    expect(details).not.toHaveAttribute('open');
    expect(screen.getByRole('article', { name: /美国/ }).querySelector('.region-details')).toBeNull();

    await user.click(summary);
    expect(details).toHaveAttribute('open');
    const excessTable = card.getByRole('table', { name: tableName });
    const excess = within(excessTable);
    expect(excess.getAllByRole('row')).toHaveLength(21);
    expect(excess.getAllByRole('columnheader').map((header) => header.textContent?.trim()))
      .toEqual(within(card.getByRole('table', { name: '日本入选节点' }))
        .getAllByRole('columnheader').map((header) => header.textContent?.trim()));
    const firstRow = within(excess.getAllByRole('row')[1]!);
    expect(firstRow.getByRole('cell', { name: '大阪 06' })).toBeInTheDocument();
    expect(firstRow.getByRole('cell', { name: '192.0.••.56' })).toBeInTheDocument();
    expect(firstRow.getByRole('cell', { name: '83 ms' })).toBeInTheDocument();
    expect(firstRow.getByRole('button', { name: '将大阪 06导入 Shadowrocket' })).toHaveTextContent('小火箭');
    expect(excessTable).not.toHaveTextContent('超出地区上限');
    expect(jpCard).not.toHaveTextContent(
      /Gemini 访问受限|暂时无法确认|出口 IP 无法确认|出口 IP 发生变化|延迟检测失败|延迟超过阈值|转换异常|出口重复|出口地区未知/,
    );

    await chooseLimit(user, 5, '每个地区 1 个');
    expect(card.getByText('超出地区上限 24 个')).toBeInTheDocument();
    expect(excess.getAllByRole('row')).toHaveLength(25);
    expect(excess.getAllByRole('row')[1]).toHaveTextContent('大阪 02');
    expect(within(card.getByRole('table', { name: '日本入选节点' })).getAllByRole('row')).toHaveLength(2);

    await chooseLimit(user, 1, '每个地区 5 个');
    expect(card.getByText('超出地区上限 20 个')).toBeInTheDocument();
    expect(excess.getAllByRole('row')).toHaveLength(21);
    expect(excess.getAllByRole('row')[1]).toHaveTextContent('大阪 06');
  });

  it('超出上限的混合节点保留本轮通过与上次通过标记', async () => {
    const { user } = await renderLoggedInApp({ home: { scenario: 'single_source' } });
    const card = within(screen.getByRole('article', { name: /日本/ }));
    expect(card.queryByText(/超出地区上限/)).not.toBeInTheDocument();

    await chooseLimit(user, 5, '每个地区 1 个');
    await user.click(card.getByText('超出地区上限 3 个'));
    const excess = within(card.getByRole('table', { name: '日本超出地区上限节点' }));
    expect(excess.getByRole('row', { name: /大阪 02/ })).toHaveTextContent('Gemini 可访问');
    const carried = excess.getByRole('row', { name: /东京 03/ });
    expect(carried).toHaveTextContent(/上次通过 .+/);
    expect(carried).toHaveClass('carried-row');

    await chooseLimit(user, 1, '每个地区 5 个');
    expect(screen.getByRole('article', { name: /日本/ }).querySelector('.region-details')).toBeNull();
  });

  it('全拒空结果仍可查看检测明细，且不显示复制入口', async () => {
    const { user } = await renderLoggedInApp({ home: { scenario: 'empty' } });
    expect(screen.getByRole('heading', { name: /优选节点 0/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '本轮没有节点入选' })).toBeInTheDocument();
    expect(screen.getByText('246 个节点均提示 Gemini 访问受限。')).toBeInTheDocument();
    expect(screen.getByText(/原始节点已保留/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '复制 Clash Provider' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '管理链接' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '查看检测结果' }));
    const dialog = await screen.findByRole('dialog', { name: '订阅源检测概览' });
    const main = within(dialog).getByRole('button', { name: /常用线路.*最终合格 0/ });
    await user.click(main);
    const details = within(document.getElementById(main.getAttribute('aria-controls')!)!);
    expect(details.getByText('没过 Gemini 检测').nextElementSibling).toHaveTextContent('132');
    expect(details.queryByText('其他未入选')).not.toBeInTheDocument();
  });

  it('延迟超阈值与 Gemini 未通过分别计数', async () => {
    const { user } = await renderLoggedInApp({ home: { scenario: 'empty_latency_prefilter' } });
    expect(screen.getByText('2 个节点延迟均超过阈值。')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '查看检测结果' }));
    const dialog = within(await screen.findByRole('dialog', { name: '订阅源检测概览' }));
    await user.click(dialog.getByRole('button', { name: /常用线路/ }));
    expect(dialog.getByText('延迟超过 1000 ms').nextElementSibling).toHaveTextContent('2');
    expect(dialog.getByText('没过 Gemini 检测').nextElementSibling).toHaveTextContent('0');
  });
});

describe('首页发布与回退状态', () => {
  it('首次全未知计入 Gemini 未通过，仍不提供复制入口', async () => {
    const { user } = await renderLoggedInApp({ home: { scenario: 'unpublished_unknown' } });
    expect(screen.getByRole('heading', { name: '本轮没有节点入选' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '复制 Clash Provider' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '查看检测结果' }));
    const dialog = await screen.findByRole('dialog', { name: '订阅源检测概览' });
    const result = within(dialog).getByRole('button', { name: /常用线路.*最终合格 0/ });
    await user.click(result);
    expect(within(dialog).getByText('没过 Gemini 检测').nextElementSibling).toHaveTextContent('1');
  });

  it.each([
    ['unpublished_no_sources', '还没有订阅源', /添加订阅源后/, '添加订阅源'],
    ['unpublished_all_disabled', '所有订阅源已停用', /启用来源/, '管理订阅源'],
    ['unpublished_no_cache', '订阅源拉取失败，暂无可用缓存', /更换来源后重试/, '更换来源重试'],
  ] as const)(
    '%s 分别引导添加、启用或更换来源，不显示复制入口',
    async (scenario, title, description, action) => {
      const { user } = await renderLoggedInApp({ home: { scenario } });
      expect(screen.getByRole('heading', { name: /优选节点 0/ })).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
      expect(screen.getByText(description)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: action })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '复制 Clash Provider' })).not.toBeInTheDocument();
      const trigger = screen.getByRole('button', { name: /已检测 0 个节点/ });
      if (scenario === 'unpublished_no_sources') {
        expect(trigger).toBeDisabled();
      } else {
        await user.click(trigger);
        const dialog = within(await screen.findByRole('dialog', { name: '订阅源检测概览' }));
        expect(dialog.getByText('共 3 个订阅源')).toBeVisible();
        expect(dialog.getAllByText('尚未检测')).toHaveLength(3);
        expect(dialog.getAllByText('—')).toHaveLength(3);
        expect(dialog.queryByRole('button', { name: /常用线路/ })).not.toBeInTheDocument();
        if (scenario === 'unpublished_all_disabled') {
          expect(dialog.getAllByText('已停用')).toHaveLength(3);
          expect(dialog.getByText('132')).toBeVisible();
        }
      }
    },
  );

  it('缓存复测提示可关闭，检测概览仍保留状态', async () => {
    const { user } = await renderLoggedInApp({ home: { scenario: 'cache_retest' } });
    const note = noteByClass('toast-info');
    expect(note).toHaveTextContent('缓存复测通过');
    expect(note).toHaveTextContent('旅行线路');
    expect(note).toHaveTextContent('拉取超时');
    expect(note).toHaveTextContent('新通过的节点');
    expect(screen.getAllByText('Gemini 可访问')).toHaveLength(4);
    expect(screen.queryByText(/上次通过/)).not.toBeInTheDocument();
    expect(screen.queryByText(/沿用旧结果/)).not.toBeInTheDocument();

    await user.click(within(note).getByRole('button', { name: '关闭提示' }));
    expect(note).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '已检测 246 个节点 · 查看明细' }));
    const dialog = await screen.findByRole('dialog', { name: '订阅源检测概览' });
    expect(within(dialog).getByRole('status')).toHaveTextContent('缓存复测通过：旅行线路');
  });

  it.each([
    [750, '延迟超过 750 ms'],
    [0, '延迟超过阈值'],
  ] as const)('概览使用运行阈值 %s，并保留缓存复测失败提示', async (threshold, label) => {
    const user = userEvent.setup();
    const api = createMockHomeApi({ scenario: 'cache_retest' });
    const snapshot = await api.getSnapshot();
    vi.spyOn(api, 'getSnapshot').mockResolvedValue({
      ...snapshot,
      prefilterMaxLatencyMs: threshold,
      cacheRetest: { ...snapshot.cacheRetest!, passed: false },
    });
    render(<FeedbackProvider><HomeRegion api={api} onOpenSources={() => {}} /></FeedbackProvider>);
    await user.click(await screen.findByRole('button', { name: /已检测 246 个节点/ }));
    const overview = within(await screen.findByRole('dialog', { name: '订阅源检测概览' }));
    expect(overview.getByRole('status')).toHaveTextContent('缓存复测失败：旅行线路');
    const main = overview.getByRole('button', { name: /常用线路/ });
    await user.click(main);
    const details = within(document.getElementById(main.getAttribute('aria-controls')!)!);
    expect(details.getByText(label).nextElementSibling).toHaveTextContent('0');
  });

  it('同轮的范围、缓存复测和沿用旧结果合并为一条提示，新任务可再次提示', async () => {
    const user = userEvent.setup();
    const baseApi = createMockHomeApi({ scenario: 'single_source' });
    const snapshot = await baseApi.getSnapshot();
    const renderHome = (resultTaskId: string) => (
      <FeedbackProvider>
        <HomeRegion
          api={{
            ...baseApi,
            getSnapshot: async () => ({
              ...snapshot,
              resultTaskId,
              cacheRetest: { sourceIds: ['src-1'], sourceNames: ['常用线路'], failedReason: null, passed: true },
            }),
          }}
          onOpenSources={() => undefined}
        />
      </FeedbackProvider>
    );
    const { rerender } = render(renderHome('task-first'));
    const first = await screen.findByText(/本轮仅检测.*缓存复测通过.*沿用旧结果/);
    expect(first).toHaveTextContent('缓存复测通过：来源「常用线路」');
    expect(first).toHaveTextContent('沿用旧结果：4 个节点');
    expect(screen.getAllByRole('button', { name: '关闭提示' })).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: '关闭提示' }));

    rerender(renderHome('task-second'));
    await screen.findByText(/本轮仅检测.*缓存复测通过.*沿用旧结果/);
    await user.click(screen.getByRole('button', { name: '关闭提示' }));
    rerender(renderHome('task-first'));
    await screen.findByRole('button', { name: '已检测 2 个节点 · 查看明细' });
    expect(screen.queryByText(/本轮仅检测.*缓存复测通过/)).not.toBeInTheDocument();
    expect(screen.queryByText(/沿用旧结果/)).not.toBeInTheDocument();
  });

  it('沿用旧结果标出数量、来源、最早确认时间与原因，节点显示上次通过且不带当前通过标记', async () => {
    const { user } = await renderLoggedInApp({ home: { scenario: 'carried_over' } });
    expect(screen.getByRole('heading', { name: /优选节点 4/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /已检测 8 个节点/ })).toBeInTheDocument();
    expect(screen.getByText(/本轮仅检测「常用线路」8 个节点；当前分发 4 个节点/)).toBeInTheDocument();

    expect(document.querySelector('.carry-note')).not.toBeInTheDocument();
    const toast = noteByClass('toast-info');
    expect(toast).toHaveTextContent(
      /沿用旧结果：4 个节点；来源：常用线路、备用线路；最早确认时间：昨天 \d{2}:\d{2}；原因：本次范围内全部无法确认、未纳入本轮检测范围。/,
    );

    const cards = screen.getAllByRole('article');
    expect(cards).toHaveLength(2);
    expect(screen.queryByText('Gemini 可访问')).not.toBeInTheDocument();
    for (const card of cards) {
      expect(within(card).getByText('上次通过')).toBeInTheDocument();
    }
    const jpTable = screen.getByRole('table', { name: '日本入选节点' });
    expect(within(jpTable).getAllByText(/上次通过/)).toHaveLength(2);
    expect(within(jpTable).queryByText('Gemini 可访问')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /已检测 8 个节点/ }));
    const dialog = await screen.findByRole('dialog', { name: '订阅源检测概览' });
    const overview = within(dialog);
    const main = overview.getByRole('button', { name: /常用线路.*最终合格 0/ });
    await user.click(main);
    const details = within(document.getElementById(main.getAttribute('aria-controls')!)!);
    expect(details.getByText('没过 Gemini 检测').nextElementSibling).toHaveTextContent('8');
    expect(overview.queryByText(/沿用旧结果/)).not.toBeInTheDocument();
  });

  it.each(['suspended', 'published_empty'] as const)('沿用数据仍存在但首页状态为 %s 时，不提示沿用旧结果', async (state) => {
    const api = createMockHomeApi({ scenario: 'carried_over' });
    const snapshot = await api.getSnapshot();
    vi.spyOn(api, 'getSnapshot').mockResolvedValue({
      ...snapshot,
      state,
      regions: state === 'published_empty' ? [] : snapshot.regions,
    });
    render(<FeedbackProvider><HomeRegion api={api} onOpenSources={() => {}} /></FeedbackProvider>);
    await screen.findByRole('heading', { name: /优选节点 0/ });
    expect(screen.queryByText(/沿用旧结果/)).not.toBeInTheDocument();
  });

  it('暂停分发优先显示范围与原因，不推荐复制受影响链接', async () => {
    const { user } = await renderLoggedInApp({ home: { scenario: 'suspended' } });
    expect(screen.getByRole('heading', { name: /优选节点 0/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '分发已暂停' })).toBeInTheDocument();
    expect(screen.getByText('写入中断，无法确认失效项已撤下，已暂停全部分发。')).toBeInTheDocument();
    expect(screen.getByText('影响范围').nextElementSibling).toHaveTextContent('全部分发');
    expect(screen.getByText('暂停原因').nextElementSibling).toHaveTextContent('无法确认失效项已撤下');
    expect(screen.getByText('开始时间').nextElementSibling).toHaveTextContent(/\d{1,2}:\d{2}/);
    expect(screen.queryByRole('button', { name: '复制 Clash Provider' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '管理链接' })).not.toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '查看检测结果' }));
    const dialog = await screen.findByRole('dialog', { name: '订阅源检测概览' });
    expect(within(dialog).getByRole('status')).toHaveTextContent('分发已暂停');
  });

  it('单源更新分列本轮检测数与当前分发数，混合地区分别标明新旧结果', async () => {
    const { user } = await renderLoggedInApp({ home: { scenario: 'single_source' } });
    expect(screen.getByRole('heading', { name: /优选节点 6/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /已检测 2 个节点/ })).toBeInTheDocument();
    expect(screen.getByText(/本轮仅检测「常用线路」2 个节点；当前分发 6 个节点/)).toBeInTheDocument();
    expect(noteByClass('toast-info')).toHaveTextContent('沿用旧结果：4 个节点');

    const cards = screen.getAllByRole('article');
    const jpCard = cards[0]!;
    expect(within(jpCard).getByText('Gemini 可访问 2 个')).toBeInTheDocument();
    expect(within(jpCard).getByText('上次通过 2 个')).toBeInTheDocument();
    const jpRows = within(within(jpCard).getByRole('table', { name: '日本入选节点' })).getAllByRole('row');
    const currentRow = jpRows[1]!;
    expect(within(currentRow).getByText('东京 01')).toBeInTheDocument();
    expect(within(currentRow).getByText('Gemini 可访问')).toBeInTheDocument();
    expect(within(currentRow).queryByText(/上次通过/)).not.toBeInTheDocument();
    const carriedRow = jpRows[3]!;
    expect(within(carriedRow).getByText('东京 03')).toBeInTheDocument();
    expect(within(carriedRow).getByText(/上次通过/)).toBeInTheDocument();

    const usCard = cards[1]!;
    expect(within(usCard).queryByText(/Gemini 可访问/)).not.toBeInTheDocument();
    expect(within(usCard).getByText('上次通过')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /已检测 2 个节点/ }));
    const dialog = await screen.findByRole('dialog', { name: '订阅源检测概览' });
    const overview = within(dialog);
    expect(overview.getByRole('button', { name: /常用线路.*最终合格 2/ })).toBeVisible();
    expect(overview.getByRole('button', { name: /备用线路.*最终合格 4/ })).toBeVisible();
    expect(overview.getByText('尚未检测')).toBeVisible();
  });
});
