import { afterEach, describe, expect, it } from 'vitest';
import { convertTree, loadTraditionalConverter, startTraditionalConversion, stopTraditionalConversion } from '../traditionalDom';
import { resolveInitialChineseScript } from '../../utils/chineseScript';

describe('traditionalDom', () => {
  afterEach(() => {
    stopTraditionalConversion();
    document.body.innerHTML = '';
  });

  it('converts text and text attributes to Taiwan Traditional, keeping 台 and skipping opted-out nodes', async () => {
    document.body.innerHTML = `
      <div id="root">
        <p>设置自选股 台积电 数据</p>
        <em>股票代码 参数</em>
        <input placeholder="输入股票代码" />
        <button aria-label="切换主题">x</button>
        <span data-no-convert="" aria-label="切换为简体">简</span>
        <code>数据</code>
      </div>`;
    const convert = await loadTraditionalConverter();
    convertTree(document.body, convert);

    expect(document.querySelector('p')?.textContent).toBe('設定自選股 台積電 資料');
    expect(document.querySelector('em')?.textContent).toBe('股票代碼 參數');
    expect(document.querySelector('input')?.getAttribute('placeholder')).toBe('輸入股票代碼');
    expect(document.querySelector('button')?.getAttribute('aria-label')).toBe('切換主題');
    expect(document.querySelector('span')?.textContent).toBe('简');
    expect(document.querySelector('span')?.getAttribute('aria-label')).toBe('切换为简体');
    expect(document.querySelector('code')?.textContent).toBe('数据');
  });

  it('converts content rendered after conversion starts', async () => {
    await startTraditionalConversion(document.body);
    const node = document.createElement('div');
    node.textContent = '历史分析';
    document.body.appendChild(node);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(node.textContent).toBe('歷史分析');

    node.firstChild!.nodeValue = '回测结果';
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(node.textContent).toBe('回測結果');
  });

  it('converts the document title, including titles pages set later', async () => {
    document.title = '每日选股分析 - DSA';
    await startTraditionalConversion(document.body);
    expect(document.title).toBe('每日選股分析 - DSA');

    document.title = '系统设置 - DSA';
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.title).toBe('系統設定 - DSA');
  });

  it('defaults to Traditional only for Traditional Chinese locales', () => {
    expect(resolveInitialChineseScript({ navigatorLike: { language: 'zh-TW', languages: ['zh-TW'] } })).toBe('hant');
    expect(resolveInitialChineseScript({ navigatorLike: { language: 'zh-CN', languages: ['zh-CN'] } })).toBe('hans');
    expect(resolveInitialChineseScript({ navigatorLike: { language: 'en-US', languages: ['en-US'] } })).toBe('hans');
    const storage = { getItem: () => 'hans' } as unknown as Storage;
    expect(resolveInitialChineseScript({ storage, navigatorLike: { language: 'zh-TW', languages: ['zh-TW'] } })).toBe('hans');
  });
});
