import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import { DOMParser } from '@xmldom/xmldom';

export function parseOfficeXml(xml: string, name: string) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error(`Unexpected DTD in generated artifact: ${name}`);
  return new DOMParser({ onError: (level, message) => { throw new Error(`Invalid ${name}: ${level}: ${message}`); } }).parseFromString(xml, 'application/xml');
}

export async function validatePptxPackage(bytes: Buffer): Promise<JSZip> {
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  if (!zip.file('[Content_Types].xml') || !zip.file('ppt/presentation.xml') || !Object.keys(zip.files).some(name => /^ppt\/slides\/slide\d+\.xml$/.test(name))) {
    throw new Error('PPTX package is incomplete');
  }
  for (const [name, file] of Object.entries(zip.files)) {
    if (!file.dir && /\.(xml|rels|svg)$/.test(name)) parseOfficeXml(await file.async('string'), name);
  }
  return zip;
}

/** ZIP metadata, timestamps and PptxGenJS's process-wide chart counters may differ. */
export async function officeSemanticHashes(bytes: Buffer): Promise<Record<string, string>> {
  const hashes: Record<string, string> = Object.create(null);
  async function visit(archive: Buffer, prefix: string) {
    const zip = await JSZip.loadAsync(archive, { checkCRC32: true });
    const chartIds = Object.keys(zip.files).flatMap(name => {
      const match = /^ppt\/charts\/chart(\d+)\.xml$/.exec(name);
      return match ? [Number(match[1])] : [];
    }).sort((a, b) => a - b);
    const chartOrdinals = new Map(chartIds.map((id, index) => [id, index + 1]));
    const normalizeName = (name: string) => name.replace(/((?:^|\/)(?:charts\/(?:_rels\/)?chart|embeddings\/Microsoft_Excel_Worksheet))(\d+)(?=\.(?:xml|xlsx)(?:\.rels)?$)/g,
      (_match, stem: string, id: string) => stem + (chartOrdinals.get(Number(id)) ?? id));
    for (const name of Object.keys(zip.files).sort()) {
      const part = zip.file(name);
      if (!part) continue;
      if (name.endsWith('.xlsx')) {
        await visit(await part.async('nodebuffer'), `${prefix}${normalizeName(name)}/`);
        continue;
      }
      let value: string | Buffer = await part.async('nodebuffer');
      if (name === 'docProps/core.xml') {
        value = value.toString().replace(/(<dcterms:(?:created|modified)\b[^>]*>)[^<]*(<\/dcterms:(?:created|modified)>)/g, '$1$2');
      } else if (chartOrdinals.size && (name === '[Content_Types].xml' || name.endsWith('.rels'))) {
        value = value.toString().replace(/\b(PartName|Target)="([^"]+)"/g,
          (_match, attribute: string, target: string) => `${attribute}="${normalizeName(target)}"`);
      }
      hashes[prefix + normalizeName(name)] = createHash('sha256').update(value).digest('hex');
    }
  }
  await visit(bytes, '');
  return hashes;
}
