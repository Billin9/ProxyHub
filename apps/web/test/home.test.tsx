import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderLoggedInApp, stubClipboard, stubExecCommand } from './helpers.tsx';

describe('首页框架、上限与统一反馈', () => {
  it('按草图呈现统计、双列地区的模拟数据与页头入口', async () => {
    const { user } = await renderLoggedInApp();
    expect(screen.getByRole('heading', { name: /优选节点 18/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /已检测 246 个节点/ })).toBeInTheDocument();
    expect(screen.getByText('4 个国家和地区')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /订阅源 3/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /配置订阅/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '修改密码' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '退出登录' })).toBeInTheDocument();

    const groups = document.querySelector('.groups');
    expect(groups).not.toBeNull();
    expect(groups).toHaveClass('groups');
    expect(screen.getAllByRole('article')).toHaveLength(4);
    expect(screen.getByRole('table', { name: '日本入选节点' })).toBeInTheDocument();
    expect(within(screen.getByRole('table', { name: '日本入选节点' })).getAllByRole('row')).toHaveLength(6);

    // 首屏复制快捷入口
    const clashCopy = screen.getByRole('button', { name: '复制 Clash Provider' });
    const qxCopy = screen.getByRole('button', { name: '复制 QX Server Remote' });
    expect(clashCopy).toBeEnabled();
    expect(qxCopy).toBeEnabled();
  });

  it('调整地区上限立即刷新数量，自定义校验保留原值', async () => {
    const { user } = await renderLoggedInApp();
    const limitButton = screen.getByRole('button', { name: '每个地区最多 5 个' });
    await user.click(limitButton);

    const menu = await screen.findByRole('group', { name: '每个地区最多保留的出口数' });
    await user.click(within(menu).getByRole('button', { name: '每个地区 3 个' }));
    expect(screen.getByRole('heading', { name: /优选节点 12/ })).toBeInTheDocument();
    expect(screen.getByText('每个地区最多 3 个，当前共入选 12 个节点')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: '每个地区最多保留的出口数' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '每个地区最多 3 个' })).toHaveFocus();

    // 自定义无效输入：0、非数字、空均保留原值 3
    const trigger = screen.getByRole('button', { name: '每个地区最多 3 个' });
    await user.click(trigger);
    await user.click(await screen.findByRole('button', { name: '自定义数量…' }));
    const input = screen.getByLabelText('每个地区最多保留');
    expect(input).toHaveValue('3');
    for (const invalid of ['0', '-1', '1.5', 'abc', '99999999999999999999', '']) {
      await user.clear(input);
      if (invalid) await user.type(input, invalid);
      await user.click(screen.getByRole('button', { name: '应用' }));
      expect(screen.getByRole('alert')).toHaveTextContent('请填写有效的正整数');
      expect(screen.getByRole('heading', { name: /优选节点 12/ })).toBeInTheDocument();
    }

    await user.clear(input);
    await user.type(input, '2');
    await user.click(screen.getByRole('button', { name: '应用' }));
    expect(screen.getByRole('heading', { name: /优选节点 8/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '每个地区最多 2 个' })).toBeInTheDocument();

    // 取消（Esc）不改变原值
    await user.click(screen.getByRole('button', { name: '每个地区最多 2 个' }));
    await user.click(await screen.findByRole('button', { name: '自定义数量…' }));
    const customInput = screen.getByLabelText('每个地区最多保留');
    await user.clear(customInput);
    await user.type(customInput, '9');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: '每个地区最多保留的出口数' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /优选节点 8/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '每个地区最多 2 个' })).toBeInTheDocument();
  });

  it('检测结果弹窗展示统一统计，Esc 关闭后焦点返回触发按钮', async () => {
    const { user } = await renderLoggedInApp();
    const summaryButton = screen.getByRole('button', { name: /已检测 246 个节点/ });
    await user.click(summaryButton);

    const dialog = await screen.findByRole('dialog', { name: '本轮检测结果' });
    expect(within(dialog).getByText('共检测 246 个节点，18 个入选。')).toBeInTheDocument();
    expect(within(dialog).getByText('154 个可访问')).toBeInTheDocument();
    expect(within(dialog).getByText('Gemini 访问受限').nextElementSibling).toHaveTextContent('59');
    expect(within(dialog).getByText('暂时无法确认').nextElementSibling).toHaveTextContent('33');
    expect(within(dialog).getByText('出口地区未知').nextElementSibling).toHaveTextContent('1');
    expect(within(dialog).getByText('出口 IP 发生变化').nextElementSibling).toHaveTextContent('6');
    expect(within(dialog).getByText('延迟检测失败').nextElementSibling).toHaveTextContent('4');
    expect(within(dialog).getByText('出口重复').nextElementSibling).toHaveTextContent('85');
    expect(within(dialog).getByText('超出地区上限').nextElementSibling).toHaveTextContent('40');
    expect(dialog).toHaveTextContent('页面超时 15 个');
    expect(dialog).toHaveTextContent('出口请求网络错误 6 个');
    expect(dialog).toHaveTextContent('验证码 12 个');
    expect(dialog).toHaveTextContent('复测 24 个节点，其中 5 个可访问');
    const timing = within(dialog).getByText('平均探测耗时（最长排队 8730 ms）');
    await user.tab();
    expect(timing).toHaveFocus();
    await user.click(timing);
    for (const [label, time] of [
      ['浏览器排队', 2350], ['出口前', 210], ['页面探测', 3710], ['出口后', 190],
      ['延迟测量', 105], ['释放绑定', 45], ['单节点总耗时', 6700],
    ] as const) {
      const value = within(dialog).getByText(label).nextElementSibling;
      expect(value).toBeVisible();
      expect(value).toHaveTextContent(`${time} ms`);
    }

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(summaryButton).toHaveFocus();
  });

  it('复制成功原位显示已复制；复制失败可重试同一地址并播报状态', async () => {
    const { user } = await renderLoggedInApp();
    const writeText = stubClipboard(async () => undefined);
    const copyButton = screen.getByRole('button', { name: '复制 Clash Provider' });
    await user.click(copyButton);
    expect(await screen.findByText('✓ 已复制')).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith('https://proxyhub.example/feeds/clash/5');
    expect(await screen.findByText('复制 Clash Provider：已复制')).toBeInTheDocument();

    // 复制失败：按钮原位提示重试，错误通过 alert 播报
    resetClipboardToFailing();
    const qxButton = screen.getByRole('button', { name: '复制 QX Server Remote' });
    await user.click(qxButton);
    expect(await within(qxButton).findByText('复制失败，重试')).toBeInTheDocument();
    expect(await screen.findByText('复制 QX Server Remote：复制失败，请重试')).toBeInTheDocument();
    expect(qxButton).toHaveAccessibleName('复制失败，重试');

    // 恢复后重试同一地址
    const retryWrite = stubClipboard(async () => undefined);
    await user.click(screen.getByRole('button', { name: '复制失败，重试' }));
    await waitFor(() =>
      expect(retryWrite).toHaveBeenCalledWith('https://proxyhub.example/feeds/qx/5'),
    );
    expect(await within(qxButton).findByText('✓ 已复制')).toBeInTheDocument();
  });

  it('小火箭导出弹窗复制失败可重试，Esc 关闭焦点回到节点行', async () => {
    const { user } = await renderLoggedInApp();
    const writeText = stubClipboard(async () => undefined);
    const rocket = screen.getByRole('button', { name: '将东京 01导入 Shadowrocket' });
    await user.click(rocket);
    const dialog = await screen.findByRole('dialog', { name: '导出到 Shadowrocket' });
    expect(within(dialog).getByText('东京 01')).toBeInTheDocument();
    expect(within(dialog).getByText('192.0.••.18')).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: '复制「东京 01」的单节点订阅链接' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://proxyhub.example/sr/jp-1'));
    expect(await within(dialog).findByText('✓ 已复制')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(rocket).toHaveFocus();
  });
});

function resetClipboardToFailing() {
  Object.defineProperty(navigator, 'clipboard', {
    value: {
      writeText: async () => {
        throw new Error('clipboard denied');
      },
    },
    configurable: true,
    writable: true,
  });
  stubExecCommand(false);
}
