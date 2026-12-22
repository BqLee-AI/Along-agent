// Minimal strict XML parser for OOXML (DOCX/XLSX) parts.
// Unconditionally rejects DOCTYPE, ENTITY declarations (preventing XXE and
// billion-laughs expansion), excessive nesting depth, and excessive node counts.
import { ATTACHMENT_XML_MAX_DEPTH, ATTACHMENT_XML_MAX_NODES } from './constants.js';

export class XmlSecurityError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface XmlNode {
  name: string;
  localName: string;
  attrs: Record<string, string>;
  children: Array<XmlNode | string>;
}

const FORBIDDEN_DTD_RE = /<!\s*(?:DOCTYPE|ENTITY)\b/iu;

function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(
    /&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z]+));/gu,
    (match, hex, dec, named) => {
      if (hex) {
        const code = Number.parseInt(hex, 16);
        if (Number.isFinite(code) && code > 0 && code <= 0x10ffff)
          return String.fromCodePoint(code);
        return '';
      }
      if (dec) {
        const code = Number.parseInt(dec, 10);
        if (Number.isFinite(code) && code > 0 && code <= 0x10ffff)
          return String.fromCodePoint(code);
        return '';
      }
      switch (named) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        default:
          // Never expand custom/external entities.
          throw new XmlSecurityError(
            'XML_CUSTOM_ENTITY_FORBIDDEN',
            `禁止解析非标准 XML 实体：${match}`,
          );
      }
    },
  );
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
  for (const match of raw.matchAll(attrRe)) {
    const key = match[1]!;
    const value = decodeXmlEntities(match[2] ?? match[3] ?? '');
    attrs[key] = value;
    const colon = key.indexOf(':');
    if (colon >= 0) {
      const local = key.slice(colon + 1);
      if (!(local in attrs)) attrs[local] = value;
    }
  }
  return attrs;
}

export function parseSafeXml(xml: string): XmlNode {
  if (xml.includes('\0')) {
    throw new XmlSecurityError('XML_INVALID_NUL', 'XML 包含非法 NUL 字节。');
  }
  if (FORBIDDEN_DTD_RE.test(xml)) {
    throw new XmlSecurityError(
      'XML_XXE_FORBIDDEN',
      '安全策略禁止包含 DOCTYPE 或 ENTITY 声明的 XML。',
    );
  }

  const root: XmlNode = { name: '#document', localName: '#document', attrs: {}, children: [] };
  const stack: XmlNode[] = [root];
  let nodeCount = 0;
  let pos = 0;
  const len = xml.length;

  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) {
      const tail = xml.slice(pos);
      if (tail) stack[stack.length - 1]!.children.push(decodeXmlEntities(tail));
      break;
    }
    if (lt > pos) {
      stack[stack.length - 1]!.children.push(decodeXmlEntities(xml.slice(pos, lt)));
    }
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end < 0) throw new XmlSecurityError('XML_MALFORMED', 'XML 注释未闭合。');
      pos = end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end < 0) throw new XmlSecurityError('XML_MALFORMED', 'XML 处理指令未闭合。');
      pos = end + 2;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end < 0) throw new XmlSecurityError('XML_MALFORMED', 'XML CDATA 未闭合。');
      stack[stack.length - 1]!.children.push(xml.slice(lt + 9, end));
      pos = end + 3;
      continue;
    }
    if (xml.startsWith('<!', lt)) {
      throw new XmlSecurityError('XML_XXE_FORBIDDEN', '禁止 XML 声明指令。');
    }

    const gt = xml.indexOf('>', lt + 1);
    if (gt < 0) throw new XmlSecurityError('XML_MALFORMED', 'XML 标签未闭合。');
    const inner = xml.slice(lt + 1, gt).trim();
    pos = gt + 1;

    if (inner.startsWith('/')) {
      const closingName = inner.slice(1).trim();
      const top = stack[stack.length - 1];
      if (!top || stack.length === 1 || top.name !== closingName) {
        throw new XmlSecurityError('XML_MALFORMED', `XML 结束标签不匹配：${closingName}`);
      }
      stack.pop();
      continue;
    }

    const selfClosing = inner.endsWith('/');
    const body = selfClosing ? inner.slice(0, -1).trim() : inner;
    const spaceIdx = body.search(/\s/u);
    const tagName = spaceIdx < 0 ? body : body.slice(0, spaceIdx);
    if (!tagName) throw new XmlSecurityError('XML_MALFORMED', 'XML 空标签名。');
    const attrPart = spaceIdx < 0 ? '' : body.slice(spaceIdx + 1);
    const colon = tagName.indexOf(':');
    const localName = colon >= 0 ? tagName.slice(colon + 1) : tagName;

    nodeCount++;
    if (nodeCount > ATTACHMENT_XML_MAX_NODES) {
      throw new XmlSecurityError('XML_NODE_LIMIT', 'XML 节点数超过安全上限。');
    }
    const node: XmlNode = {
      name: tagName,
      localName,
      attrs: attrPart ? parseAttributes(attrPart) : {},
      children: [],
    };
    stack[stack.length - 1]!.children.push(node);
    if (!selfClosing) {
      if (stack.length >= ATTACHMENT_XML_MAX_DEPTH) {
        throw new XmlSecurityError('XML_DEPTH_LIMIT', 'XML 嵌套深度超过安全上限。');
      }
      stack.push(node);
    }
  }

  if (stack.length !== 1) {
    throw new XmlSecurityError('XML_MALFORMED', 'XML 存在未闭合标签。');
  }
  const docElement = root.children.find((child): child is XmlNode => typeof child !== 'string');
  if (!docElement) {
    throw new XmlSecurityError('XML_MALFORMED', 'XML 缺少根元素。');
  }
  return docElement;
}

export function xmlChildrenByLocal(node: XmlNode, localName: string): XmlNode[] {
  const out: XmlNode[] = [];
  for (const child of node.children) {
    if (typeof child !== 'string' && child.localName === localName) out.push(child);
  }
  return out;
}

export function xmlFirstChildByLocal(node: XmlNode, localName: string): XmlNode | undefined {
  for (const child of node.children) {
    if (typeof child !== 'string' && child.localName === localName) return child;
  }
  return undefined;
}

export function xmlTextContent(node: XmlNode): string {
  let out = '';
  for (const child of node.children) {
    if (typeof child === 'string') out += child;
    else out += xmlTextContent(child);
  }
  return out;
}
