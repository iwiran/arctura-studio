import MarkdownIt from 'markdown-it';
import JSZip from 'jszip';
import { getChapter, listChapters, listProjects } from './db.js';

const MAX_EXPORT_TEXT_BYTES = 50 * 1024 * 1024;
const markdown = new MarkdownIt({
  html: false,
  linkify: false,
  typographer: true,
  xhtmlOut: true,
});
markdown.disable(['link', 'image', 'autolink']);

const stylesheet = `body {
  margin: 5%;
  font-family: serif;
  line-height: 1.8;
  color: #111;
}
h1, h2, h3 { text-align: center; line-height: 1.45; }
h1 { font-size: 1.8em; margin: 1.5em 0 1em; }
h2 { font-size: 1.3em; margin: 2em 0 1em; }
h3 { font-size: 1.1em; margin: 1.5em 0 .75em; }
p { margin: 0 0 1em; text-indent: 2em; }
blockquote { margin: 1em 2em; color: #555; }
ul, ol { margin: 1em 0; }
hr { border: 0; border-top: 1px solid #aaa; margin: 2em 0; }
.title-page { text-align: center; padding-top: 25%; }
.title-page p { text-indent: 0; }
.volume { text-align: center; padding-top: 30%; }
`;

function xml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function xhtml(title, body, className = '', stylesheetPath = '../styles.css') {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN" lang="zh-CN">
  <head>
    <title>${xml(title)}</title>
    <link rel="stylesheet" type="text/css" href="${xml(stylesheetPath)}" />
  </head>
  <body${className ? ` class="${xml(className)}"` : ''}>${body}</body>
</html>`;
}

export function safeEpubFilename(title) {
  const normalized = String(title || '未命名作品')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  const cleaned = normalized.replaceAll('_', '').trim() ? normalized : '';
  return `${cleaned || '未命名作品'}.epub`;
}

function projectForExport(projectId) {
  if (!Number.isSafeInteger(projectId) || projectId <= 0) {
    throw Object.assign(new Error('请指定要导出的作品'), { status: 400 });
  }
  const project = listProjects().find((item) => item.id === projectId);
  if (!project) throw Object.assign(new Error('作品不存在'), { status: 404 });
  const chapters = listChapters(projectId).map((item) => getChapter(item.id));
  if (!chapters.length) throw Object.assign(new Error('作品中没有可导出的章节'), { status: 400 });
  const bytes = chapters.reduce((total, chapter) => total + Buffer.byteLength(chapter.content, 'utf8'), 0);
  if (bytes > MAX_EXPORT_TEXT_BYTES) {
    throw Object.assign(new Error('作品正文超过 50 MiB，请分册后再导出'), { status: 413 });
  }
  return { project, chapters };
}

export function renderChapterMarkdown(content) {
  return markdown.render(String(content ?? ''));
}

export async function exportEpub(projectId, {
  author = '',
  includeToc = true,
  groupByVolume = true,
} = {}) {
  const { project, chapters } = projectForExport(projectId);
  const bookId = `urn:uuid:${project.work_uuid}`;
  const modified = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const archive = new JSZip();
  archive.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  archive.folder('META-INF').file('container.xml', `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`);

  const entries = [];
  const sections = [];
  let previousVolume = null;
  let currentSection = null;
  for (const [index, chapter] of chapters.entries()) {
    const fileName = `chapter-${String(index + 1).padStart(3, '0')}.xhtml`;
    const volume = groupByVolume ? String(chapter.volume || '').trim() : '';
    if (groupByVolume && volume && volume !== previousVolume) {
      const volumeFile = `volume-${String(sections.length + 1).padStart(3, '0')}.xhtml`;
      const volumeId = `volume-${sections.length + 1}`;
      entries.push({ id: volumeId, fileName: volumeFile, title: volume, kind: 'volume' });
      currentSection = { title: volume, fileName: volumeFile, id: volumeId, chapters: [] };
      sections.push(currentSection);
    } else if (!volume && (!currentSection || currentSection.title)) {
      currentSection = { title: '', fileName: null, id: `section-${sections.length + 1}`, chapters: [] };
      sections.push(currentSection);
    } else if (!groupByVolume && !currentSection) {
      currentSection = { title: '', fileName: null, id: `section-${sections.length + 1}`, chapters: [] };
      sections.push(currentSection);
    }
    previousVolume = volume;
    const entry = {
      id: `chapter-${index + 1}`,
      fileName,
      title: chapter.title || `第 ${index + 1} 章`,
      kind: 'chapter',
    };
    entries.push(entry);
    currentSection ??= { title: '', fileName: null, id: `section-${sections.length + 1}`, chapters: [] };
    if (!sections.includes(currentSection)) sections.push(currentSection);
    currentSection.chapters.push(entry);
    archive.file(`OEBPS/Text/${fileName}`, xhtml(
      entry.title,
      `<h1>${xml(entry.title)}</h1>${renderChapterMarkdown(chapter.content)}`
    ));
  }

  for (const volume of entries.filter((entry) => entry.kind === 'volume')) {
    archive.file(`OEBPS/Text/${volume.fileName}`, xhtml(volume.title, `<h1>${xml(volume.title)}</h1>`, 'volume'));
  }
  const titlePage = xhtml(project.name, `<h1>${xml(project.name)}</h1>${author ? `<p>作者：${xml(author)}</p>` : ''}`, 'title-page');
  archive.file('OEBPS/Text/title.xhtml', titlePage);
  archive.file('OEBPS/styles.css', stylesheet);

  const navItems = includeToc ? sections.map((section) => {
    if (!section.title) {
      return section.chapters.map((chapter) => `<li><a href="Text/${chapter.fileName}">${xml(chapter.title)}</a></li>`).join('');
    }
    return `<li><a href="Text/${section.fileName}">${xml(section.title)}</a><ol>${
      section.chapters.map((chapter) => `<li><a href="Text/${chapter.fileName}">${xml(chapter.title)}</a></li>`).join('')
    }</ol></li>`;
  }).join('') : `<li><a href="Text/title.xhtml">${xml(project.name)}</a></li>`;
  archive.file('OEBPS/nav.xhtml', xhtml('目录', `<nav epub:type="toc" id="toc"><h1>目录</h1><ol>${navItems}</ol></nav>`, '', 'styles.css'));

  const playOrderEntries = includeToc
    ? entries.filter((entry) => entry.kind === 'chapter')
    : [{ id: 'title', fileName: 'title.xhtml', title: project.name }];
  const playOrder = playOrderEntries.map((entry, index) =>
    `<navPoint id="navPoint-${index + 1}" playOrder="${index + 1}"><navLabel><text>${xml(entry.title)}</text></navLabel><content src="Text/${entry.fileName}"/></navPoint>`
  ).join('');
  archive.file('OEBPS/toc.ncx', `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1" xml:lang="zh-CN">
  <head><meta name="dtb:uid" content="${xml(bookId)}"/></head>
  <docTitle><text>${xml(project.name)}</text></docTitle>
  <navMap>${playOrder}</navMap>
</ncx>`);

  const manifestEntries = [
    '<item id="title" href="Text/title.xhtml" media-type="application/xhtml+xml"/>',
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
    '<item id="css" href="styles.css" media-type="text/css"/>',
    ...entries.map((entry) => `<item id="${entry.id}" href="Text/${entry.fileName}" media-type="application/xhtml+xml"/>`),
  ];
  const spineEntries = [
    '<itemref idref="title"/>',
    ...entries.map((entry) => `<itemref idref="${entry.id}"/>`),
  ];
  archive.file('OEBPS/content.opf', `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="zh-CN">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">${xml(bookId)}</dc:identifier>
    <dc:title>${xml(project.name)}</dc:title>
    <dc:language>zh-CN</dc:language>
    ${author ? `<dc:creator>${xml(author)}</dc:creator>` : ''}
    <meta property="dcterms:modified">${modified}</meta>
  </metadata>
  <manifest>${manifestEntries.join('')}</manifest>
  <spine toc="ncx">${spineEntries.join('')}</spine>
</package>`);

  return {
    data: await archive.generateAsync({ type: 'nodebuffer', mimeType: 'application/epub+zip', compression: 'DEFLATE' }),
    filename: safeEpubFilename(project.name),
    chapterCount: chapters.length,
  };
}
