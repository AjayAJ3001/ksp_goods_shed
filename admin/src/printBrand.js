import { BRAND_LOGO } from './brandLogo';

/**
 * Letterhead for every print, PDF and shared file:
 * the round KSP Goods Shed logo on the left, "KSP Goods Shed" beside it.
 * - 'slip' : 3-inch (76.2mm) roll.
 * - 'page' : A4 portrait.
 * - 'wide' : A4 landscape report.
 * Inline styles only, so the header looks the same on every page.
 */
export function brandHeader(variant = 'page', subtitle = 'RAILWAY GOODS OFFICE') {
  if (variant === 'slip') {
    return `
  <table style="width:100%;border-collapse:collapse;">
    <tr>
      <td style="width:19mm;border:0;padding:0;vertical-align:middle;">
        <img src="${BRAND_LOGO}" alt="KSP Goods Shed" style="display:block;width:18mm;height:18mm;" />
      </td>
      <td style="border:0;padding:0 0 0 2mm;vertical-align:middle;text-align:left;color:#000;">
        <div style="font-size:16px;font-weight:800;letter-spacing:0.04em;line-height:1.15;">KSP GOODS SHED</div>
        <div style="margin-top:1mm;font-size:10px;font-weight:700;line-height:1.2;">Railway Goods Shed Erode</div>
      </td>
    </tr>
  </table>`;
  }
  const wide = variant === 'wide';
  const logo = wide ? 60 : 84;
  return `
  <table style="width:100%;border-collapse:collapse;">
    <tr>
      <td style="width:${logo + 6}px;border:0;padding:0;vertical-align:middle;">
        <img src="${BRAND_LOGO}" alt="KSP Goods Shed" style="display:block;width:${logo}px;height:${logo}px;" />
      </td>
      <td style="border:0;padding:0 0 0 ${wide ? 10 : 14}px;vertical-align:middle;text-align:left;">
        <div style="font-size:${wide ? 18 : 24}px;font-weight:800;letter-spacing:0.12em;color:#0B1B33;">KSP GOODS SHED</div>
        <div style="margin-top:3px;font-size:${wide ? 9 : 11}px;letter-spacing:0.16em;font-weight:700;color:#8a6424;">${subtitle}</div>
      </td>
    </tr>
  </table>`;
}
