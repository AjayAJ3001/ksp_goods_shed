import { BRAND_LOGO } from './brandLogo';

/**
 * Letterhead for every print, PDF and shared file:
 *   [logo]            KSP            [blank, same width as logo]
 *          Railway Goods Shed - Erode
 * The blank column on the right keeps the two lines exactly in the middle of the page.
 * - 'slip' : 3-inch (76.2mm) roll.
 * - 'page' : A4 portrait.
 * - 'wide' : A4 landscape report.
 * Inline styles only, so the header looks the same on every page.
 */
export const BRAND_TITLE = 'KSP';
export const BRAND_SUBTITLE = 'Railway Goods Shed - Erode';

export function brandHeader(variant = 'page') {
  const size = {
    slip: { logo: '14mm', title: 22, sub: 10, gap: '0.5mm' },
    page: { logo: '84px', title: 34, sub: 16, gap: '4px' },
    wide: { logo: '60px', title: 26, sub: 13, gap: '3px' },
  }[variant] || { logo: '84px', title: 34, sub: 16, gap: '4px' };
  const ink = variant === 'slip' ? '#000' : '#0B1B33';
  return `
  <table style="width:100%;border-collapse:collapse;table-layout:fixed;">
    <tr>
      <td style="width:${size.logo};border:0;padding:0;vertical-align:middle;">
        <img src="${BRAND_LOGO}" alt="KSP Goods Shed" style="display:block;width:${size.logo};height:${size.logo};" />
      </td>
      <td style="border:0;padding:0 1mm;vertical-align:middle;text-align:center;color:${ink};">
        <div style="font-size:${size.title}px;font-weight:800;letter-spacing:0.18em;line-height:1.1;">${BRAND_TITLE}</div>
        <div style="margin-top:${size.gap};font-size:${size.sub}px;font-weight:700;line-height:1.2;white-space:nowrap;">${BRAND_SUBTITLE}</div>
      </td>
      <td style="width:${size.logo};border:0;padding:0;"></td>
    </tr>
  </table>`;
}
