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
  composition: { density: 'comfortable', card: 'outlined', header: 'banded', control: 'soft', separator: 'rail', labels: 'normal', icons: 'standard', markdown: 'themed' },
}

const foxDenLight = variant({
  ...shared,
  colors: {
    sidebarSurface: '#f7ead0', tabBarSurface: '#cde5e7', workbenchHeaderSurface: '#fffbf3', statusBarSurface: '#efdfbd', accentText: '#ffffff',
    canvas: '#fcf5e7', canvasEdge: '#dfc596', surface: '#fffbf3', surfaceRaised: '#fffdf8',
    surfaceSunken: '#efdfbd', input: '#fffefa', overlay: '#2c180e80', hover: '#f0e0c0',
    selected: '#ffdfc2', borderMuted: '#f1e4cb', border: '#e4cfaa', borderStrong: '#c6a577',
    text: '#4b3324', textMuted: '#705240', textSubtle: '#8f715a', textStrong: '#2c180e',
    textInverse: '#fffaf0', accent: '#a83f0b', accentMuted: '#8f3608', accentSurface: '#fdd7b0',
    accentSurfaceStrong: '#fbc996', accentBorder: '#e9a673', focusRing: '#c2500f', neutral: '#705240',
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
    diffRemovedSurfaceStrong: '#f3c4bf', diffRemovedText: '#a12339', syntaxComment: '#745842',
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
    sidebarSurface: '#2e1f15', tabBarSurface: '#2c1d14', workbenchHeaderSurface: '#36251a', statusBarSurface: '#150d09', accentText: '#24110a',
    canvas: '#2c1d14', canvasEdge: '#150d09', surface: '#36251a', surfaceRaised: '#46311f',
    surfaceSunken: '#150d09', input: '#24170f', overlay: '#080402a6', hover: '#4a3323',
    selected: '#673a1e', borderMuted: '#432e20', border: '#593d2a', borderStrong: '#82593c',
    text: '#ecdabf', textMuted: '#cbb093', textSubtle: '#a58b73', textStrong: '#fdf0dc',
    textInverse: '#24110a', accent: '#ff9a62', accentMuted: '#ff8442', accentSurface: '#54301b',
    accentSurfaceStrong: '#6d391a', accentBorder: '#a65a2e', focusRing: '#ff9a62', neutral: '#cbb093',
    neutralSurface: '#412d1f', neutralBorder: '#6b4c38', info: '#9ad4e0', infoSurface: '#1d343a',
    infoSurfaceStrong: '#264650', infoBorder: '#3f7080', success: '#a2d896', successSurface: '#27351f',
    successSurfaceStrong: '#31462a', successBorder: '#4c7846', tool: '#e8bd89', toolSurface: '#3e2b1a',
    toolSurfaceStrong: '#503924', toolBorder: '#7d5c3b', warning: '#f0d466', warningSurface: '#3d3412',
    warningSurfaceStrong: '#524617', warningBorder: '#8d7a26', danger: '#ff9aab', dangerSurface: '#472025',
    dangerSurfaceStrong: '#602a32', dangerBorder: '#9c4a56', special: '#dfb6e8', specialSurface: '#3c2839',
    specialBorder: '#7a5a7e', userSurface: '#714729', userText: '#fff3e0', assistantSurface: '#36251a',
    assistantText: '#fdf0dc', threadText: '#ecdabf', reasoningSurface: '#3a281b', reasoningSurfaceStrong: '#4a3424',
    systemSurface: '#21363a', systemSurfaceStrong: '#2b4549', systemText: '#d0e3e3', systemAccent: '#5f9da8',
    systemBorder: '#3d666d', codeSurface: '#21150e', codeText: '#f5e6ce', assistantCodeSurface: '#21150e',
    assistantCodeText: '#f5e6ce', inlineCodeSurface: '#503824', inlineCodeText: '#ffdcb6', diffAddedSurface: '#273720',
    diffAddedSurfaceStrong: '#2e4327', diffAddedText: '#a2d896', diffRemovedSurface: '#45201f',
    diffRemovedSurfaceStrong: '#5e2a2b', diffRemovedText: '#ff9aab', syntaxComment: '#bda48c',
    syntaxString: '#b2d996', syntaxNumber: '#ffb482', syntaxKeyword: '#e6b0d8', syntaxLiteral: '#9ad4e0',
    syntaxHeading: '#fdf0dc', syntaxTag: '#ff9eaa', syntaxAttribute: '#f0d466', syntaxProperty: '#abceee',
    scrollbarTrack: '#2c1d14', scrollbarThumb: '#63432f', scrollbarThumbHover: '#8a654a', contextViewport: '#f6e4ca',
    terminalBackground: '#21150e', terminalForeground: '#f5e6ce', terminalCursor: '#ff9a62', terminalSelection: '#ff9a6255',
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
