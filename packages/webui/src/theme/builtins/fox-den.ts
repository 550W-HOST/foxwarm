import type { ThemeVariant } from '../manifest'
import { checkedBuiltin, variant } from './shared'

export const THEME_FOX_DEN_ID = 'foxwarm.fox-den'

// The foxwarm.net homepage as a workbench: a cutaway of a fox's den. Content sits in cream (by night,
// lamp-lit brown) rooms, the frame around them is earth, the light tab strip is the sky above ground, and
// fox orange marks what can be acted on. Grass, sky, lantern gold and berry carry the states, so the
// warning color stays well away from the accent.
const shared: Pick<ThemeVariant, 'shape' | 'composition'> = {
  shape: {
    radiusSmallPx: 8, radiusMediumPx: 14, radiusLargePx: 22, messageRadiusPx: 18, cardRadiusPx: 14,
    controlRadiusPx: 12, tagRadiusPx: 9, composerRadiusPx: 22, cardGapPx: 4, cardInsetPx: 10,
    borderWidthPx: 1, controlHeightPx: 36,
  },
  composition: { density: 'comfortable', card: 'outlined', header: 'banded', control: 'soft', separator: 'rail', labels: 'normal', icons: 'standard' },
}

const foxDenLight = variant({
  ...shared,
  colors: {
    sidebarSurface: '#f7ead0', tabBarSurface: '#cde5e7', workbenchHeaderSurface: '#fffbf3', statusBarSurface: '#efdfbd', accentText: '#ffffff',
    canvas: '#fcf5e7', canvasEdge: '#dfc596', surface: '#fffbf3', surfaceRaised: '#fffdf8',
    surfaceSunken: '#efdfbd', input: '#fffefa', overlay: '#2c180e80', hover: '#f3e4c7',
    selected: '#ffdfc2', borderMuted: '#f1e4cb', border: '#e4cfaa', borderStrong: '#c6a577',
    text: '#4b3324', textMuted: '#705240', textSubtle: '#8f715a', textStrong: '#2c180e',
    textInverse: '#fffaf0', accent: '#a83f0b', accentMuted: '#8f3608', accentSurface: '#ffeeda',
    accentSurfaceStrong: '#ffdfc2', accentBorder: '#e9a673', focusRing: '#c2500f', neutral: '#705240',
    neutralSurface: '#f2e3c8', neutralBorder: '#d1b58b', info: '#1d6274', infoSurface: '#e5f1f0',
    infoSurfaceStrong: '#cfe5e7', infoBorder: '#a0c9d0', success: '#336843', successSurface: '#ebf2e0',
    successSurfaceStrong: '#d8e8c9', successBorder: '#b0cc9f', tool: '#85502a', toolSurface: '#f8ecd6',
    toolSurfaceStrong: '#eedbb8', toolBorder: '#d6b688', warning: '#755800', warningSurface: '#fcf4c4',
    warningSurfaceStrong: '#f6e794', warningBorder: '#d5bd4c', danger: '#ab243f', dangerSurface: '#fbe8e8',
    dangerSurfaceStrong: '#f5d1d4', dangerBorder: '#e29da6', special: '#77498a', specialSurface: '#f4eaf2',
    specialBorder: '#ceb0d3', userSurface: '#70422a', userText: '#fff3df', assistantSurface: '#fffbf3',
    assistantText: '#2c180e', threadText: '#4b3324', reasoningSurface: '#f5e9d3', reasoningSurfaceStrong: '#ead9ba',
    systemSurface: '#e9f2ee', systemSurfaceStrong: '#d6e8e5', systemText: '#3c4e4c', systemAccent: '#5f9da8',
    systemBorder: '#bad8d9', codeSurface: '#f8eeda', codeText: '#3a2415', assistantCodeSurface: '#f8eeda',
    assistantCodeText: '#3a2415', inlineCodeSurface: '#f4e3c4', inlineCodeText: '#6b371a', diffAddedSurface: '#e5efd5',
    diffAddedSurfaceStrong: '#d3e5c0', diffAddedText: '#2c6238', diffRemovedSurface: '#fbe2dd',
    diffRemovedSurfaceStrong: '#f3c4bf', diffRemovedText: '#a12339', syntaxComment: '#765a44',
    syntaxString: '#3c682c', syntaxNumber: '#a0400d', syntaxKeyword: '#883a76', syntaxLiteral: '#1d6274',
    syntaxHeading: '#2c180e', syntaxTag: '#a12843', syntaxAttribute: '#755800', syntaxProperty: '#265779',
    scrollbarTrack: '#f6ead3', scrollbarThumb: '#d4b88c', scrollbarThumbHover: '#ad8c62', contextViewport: '#5a321b',
    terminalBackground: '#fff8e9', terminalForeground: '#3a2415', terminalCursor: '#a83f0b', terminalSelection: '#e2602c3d',
  },
  effects: { shadowColor: '#4a2710', shadowOpacity: 0.16, shadowBlurPx: 18 },
})

const foxDenDark = variant({
  ...shared,
  colors: {
    sidebarSurface: '#22170f', tabBarSurface: '#1e140e', workbenchHeaderSurface: '#2a1c13', statusBarSurface: '#18100b', accentText: '#24110a',
    canvas: '#1e140e', canvasEdge: '#0e0906', surface: '#2a1c13', surfaceRaised: '#3a281c',
    surfaceSunken: '#18100b', input: '#19100b', overlay: '#080402a6', hover: '#3d2a1d',
    selected: '#55321e', borderMuted: '#34241a', border: '#483123', borderStrong: '#6d4c35',
    text: '#e8d4b7', textMuted: '#bea182', textSubtle: '#927861', textStrong: '#fbecd5',
    textInverse: '#24110a', accent: '#ff8f52', accentMuted: '#ff7a36', accentSurface: '#3b2114',
    accentSurfaceStrong: '#582d17', accentBorder: '#9a5129', focusRing: '#ff8f52', neutral: '#bea182',
    neutralSurface: '#33231a', neutralBorder: '#5a4030', info: '#8fcbd8', infoSurface: '#152a30',
    infoSurfaceStrong: '#1d3b44', infoBorder: '#356370', success: '#98d08c', successSurface: '#1a2819',
    successSurfaceStrong: '#243b23', successBorder: '#416a3f', tool: '#dfb27d', toolSurface: '#302115',
    toolSurfaceStrong: '#443020', toolBorder: '#6e5034', warning: '#edd05e', warningSurface: '#30290c',
    warningSurfaceStrong: '#473d10', warningBorder: '#7d6b1e', danger: '#ff8295', dangerSurface: '#37151a',
    dangerSurfaceStrong: '#531d26', dangerBorder: '#8c3a47', special: '#d6a8e0', specialSurface: '#2e1d2e',
    specialBorder: '#6b486f', userSurface: '#5c3a25', userText: '#fff0da', assistantSurface: '#2a1c13',
    assistantText: '#fbecd5', threadText: '#e8d4b7', reasoningSurface: '#2d1f15', reasoningSurfaceStrong: '#3b2a1d',
    systemSurface: '#18272c', systemSurfaceStrong: '#21363c', systemText: '#c5d9da', systemAccent: '#4d8a96',
    systemBorder: '#30535a', codeSurface: '#160e09', codeText: '#f3e2c8', assistantCodeSurface: '#160e09',
    assistantCodeText: '#f3e2c8', inlineCodeSurface: '#422e20', inlineCodeText: '#ffd8ae', diffAddedSurface: '#1d2b18',
    diffAddedSurfaceStrong: '#263b22', diffAddedText: '#98d08c', diffRemovedSurface: '#38161a',
    diffRemovedSurfaceStrong: '#562029', diffRemovedText: '#ff8295', syntaxComment: '#b49b83',
    syntaxString: '#a9d18c', syntaxNumber: '#ffac74', syntaxKeyword: '#e0a5d1', syntaxLiteral: '#8fcbd8',
    syntaxHeading: '#fbecd5', syntaxTag: '#ff909d', syntaxAttribute: '#edd05e', syntaxProperty: '#a0c6ea',
    scrollbarTrack: '#1b120c', scrollbarThumb: '#4d3628', scrollbarThumbHover: '#765541', contextViewport: '#f6e4ca',
    terminalBackground: '#160e09', terminalForeground: '#f3e2c8', terminalCursor: '#ff8f52', terminalSelection: '#ff8f5255',
  },
  effects: { shadowColor: '#000000', shadowOpacity: 0.4, shadowBlurPx: 18 },
})

export const THEME_FOX_DEN = checkedBuiltin({
  schemaVersion: 3,
  id: THEME_FOX_DEN_ID,
  name: 'Fox Den',
  description: 'The foxwarm.net den: cream rooms in warm earth by day, a lamp-lit burrow under a night sky.',
  author: 'Foxwarm',
  variants: { light: foxDenLight, dark: foxDenDark },
})
