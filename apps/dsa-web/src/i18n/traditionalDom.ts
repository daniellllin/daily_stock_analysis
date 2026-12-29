// Render the Simplified-Chinese UI in Traditional Chinese (Taiwan phrasing) by converting
// text nodes and a few text attributes in place, including content React renders later.
// The OpenCC dictionary is loaded lazily so Simplified/English users do not download it.

type Convert = (text: string) => string;

const CJK = /[\u4e00-\u9fff]/;
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'CODE', 'PRE', 'NOSCRIPT']);
const TEXT_ATTRIBUTES = ['placeholder', 'title', 'aria-label', 'alt'];

const PHRASE_FIXES: ReadonlyArray<[string, string]> = [
  ['程式碼', '代碼'],
  ['型別', '類型'],
  ['全域性', '全域'],
  ['引數', '參數'],
];

let converterPromise: Promise<Convert> | null = null;
let observer: MutationObserver | null = null;
let titleObserver: MutationObserver | null = null;

export function loadTraditionalConverter(): Promise<Convert> {
  if (!converterPromise) {
    converterPromise = import('opencc-js/cn2t').then((OpenCC) => {
      const toTaiwan = OpenCC.Converter({ from: 'cn', to: 'twp' });
      // OpenCC's Taiwan phrases are tuned for software copy; undo the few that misread finance UI
      // (股票代码 is a ticker, not 程式碼), and keep the everyday 台 (台積電、台股) like the
      // backend notification conversion does.
      return (text: string) => {
        let converted = toTaiwan(text).replace(/臺/g, '台');
        for (const [from, to] of PHRASE_FIXES) {
          converted = converted.split(from).join(to);
        }
        return converted;
      };
    });
  }
  return converterPromise;
}

function isSkipped(element: Element | null): boolean {
  for (let node = element; node; node = node.parentElement) {
    if (SKIP_TAGS.has(node.tagName) || node.hasAttribute('data-no-convert')) {
      return true;
    }
    if ((node as HTMLElement).isContentEditable) {
      return true;
    }
  }
  return false;
}

function convertTextNode(node: Text, convert: Convert): void {
  const value = node.nodeValue;
  if (!value || !CJK.test(value) || isSkipped(node.parentElement)) {
    return;
  }
  const converted = convert(value);
  if (converted !== value) {
    node.nodeValue = converted;
  }
}

function convertAttributes(element: Element, convert: Convert): void {
  if (isSkipped(element)) {
    return;
  }
  for (const name of TEXT_ATTRIBUTES) {
    const value = element.getAttribute(name);
    if (value && CJK.test(value)) {
      const converted = convert(value);
      if (converted !== value) {
        element.setAttribute(name, converted);
      }
    }
  }
}

export function convertTree(root: Node, convert: Convert): void {
  if (root.nodeType === Node.TEXT_NODE) {
    convertTextNode(root as Text, convert);
    return;
  }
  if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE) {
    return;
  }
  if (root.nodeType === Node.ELEMENT_NODE) {
    if (isSkipped(root as Element)) {
      return;
    }
    convertAttributes(root as Element, convert);
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE) {
      convertTextNode(node as Text, convert);
    } else {
      convertAttributes(node as Element, convert);
    }
  }
}

function convertDocumentTitle(convert: Convert): void {
  const value = document.title;
  if (!value || !CJK.test(value)) {
    return;
  }
  const converted = convert(value);
  if (converted !== value) {
    document.title = converted;
  }
}

// Pages set document.title from Simplified copy; the <title> lives in <head>, outside the body
// observer, so watch it separately to keep the browser tab and home-screen name Traditional.
function observeDocumentTitle(convert: Convert): void {
  convertDocumentTitle(convert);
  titleObserver = new MutationObserver(() => convertDocumentTitle(convert));
  titleObserver.observe(document.head, { subtree: true, childList: true, characterData: true });
}

export async function startTraditionalConversion(root: HTMLElement = document.body): Promise<void> {
  const convert = await loadTraditionalConverter();
  if (observer) {
    return;
  }
  if (document.documentElement.lang.startsWith('zh')) {
    document.documentElement.lang = 'zh-TW';
  }
  convertTree(root, convert);
  observeDocumentTitle(convert);
  observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type === 'characterData') {
        convertTextNode(mutation.target as Text, convert);
      } else if (mutation.type === 'attributes') {
        convertAttributes(mutation.target as Element, convert);
      } else {
        mutation.addedNodes.forEach((node) => convertTree(node, convert));
      }
    }
  });
  observer.observe(root, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: TEXT_ATTRIBUTES,
  });
}

export function stopTraditionalConversion(): void {
  observer?.disconnect();
  observer = null;
  titleObserver?.disconnect();
  titleObserver = null;
}
