// Initial Dew palette from the approved icon map.
export const vocationalIconPalettes = {
  blue: {
    light: {
      bg: '#DBE9FB',
      fg: '#2459AC',
      accent: '#88B6F1',
      white: '#FFFFFF',
      ink: '#233D60',
    },
    dark: {
      bg: '#1C2B40',
      fg: '#ADCCF5',
      accent: '#5879A3',
      white: '#1F344F',
      ink: '#DBE9FB',
    },
  },
  teal: {
    light: {
      bg: '#D1EDF1',
      fg: '#086C80',
      accent: '#6ACDDD',
      white: '#FFFFFF',
      ink: '#144854',
    },
    dark: {
      bg: '#143139',
      fg: '#97DBE6',
      accent: '#448895',
      white: '#143C46',
      ink: '#D1EDF1',
    },
  },
  green: {
    light: {
      bg: '#D3EDE1',
      fg: '#107454',
      accent: '#77D3AE',
      white: '#FFFFFF',
      ink: '#18473D',
    },
    dark: {
      bg: '#16302D',
      fg: '#9FDEC4',
      accent: '#4C8B75',
      white: '#173B35',
      ink: '#D3EDE1',
    },
  },
  lime: {
    light: {
      bg: '#E8EECF',
      fg: '#526F1A',
      accent: '#AECE70',
      white: '#FFFFFF',
      ink: '#374924',
    },
    dark: {
      bg: '#273120',
      fg: '#C8DC9A',
      accent: '#73894D',
      white: '#2F3D22',
      ink: '#E8EECF',
    },
  },
  amber: {
    light: {
      bg: '#F8EDC6',
      fg: '#915B08',
      accent: '#F3C254',
      white: '#FFFFFF',
      ink: '#584116',
    },
    dark: {
      bg: '#382D18',
      fg: '#F5D586',
      accent: '#A1803A',
      white: '#473717',
      ink: '#F8EDC6',
    },
  },
  orange: {
    light: {
      bg: '#FBE1CA',
      fg: '#A9470E',
      accent: '#F7A269',
      white: '#FFFFFF',
      ink: '#5F3523',
    },
    dark: {
      bg: '#3C261F',
      fg: '#F9BE94',
      accent: '#A56B48',
      white: '#4D2D21',
      ink: '#FBE1CA',
    },
  },
  coral: {
    light: {
      bg: '#F8DBD8',
      fg: '#B03840',
      accent: '#F4837F',
      white: '#FFFFFF',
      ink: '#5B282F',
    },
    dark: {
      bg: '#3A2026',
      fg: '#F6AAA6',
      accent: '#A25758',
      white: '#4A242A',
      ink: '#F8DBD8',
    },
  },
  rose: {
    light: {
      bg: '#F5DCEA',
      fg: '#A72D68',
      accent: '#ED90B6',
      white: '#FFFFFF',
      ink: '#5A2A44',
    },
    dark: {
      bg: '#392131',
      fg: '#F1B1CD',
      accent: '#9E5F7B',
      white: '#49253A',
      ink: '#F5DCEA',
    },
  },
  violet: {
    light: {
      bg: '#E7E1F9',
      fg: '#6543B2',
      accent: '#B2A0F9',
      white: '#FFFFFF',
      ink: '#3A3063',
    },
    dark: {
      bg: '#282441',
      fg: '#C9BDF9',
      accent: '#7569A8',
      white: '#312A51',
      ink: '#E7E1F9',
    },
  },
  gray: {
    light: {
      bg: '#E1E6EC',
      fg: '#3A506A',
      accent: '#A5B2C8',
      white: '#FFFFFF',
      ink: '#303B49',
    },
    dark: {
      bg: '#232A33',
      fg: '#BFC9D8',
      accent: '#6C7686',
      white: '#29323E',
      ink: '#E1E6EC',
    },
  },
  slate: {
    light: {
      bg: '#E9E1D9',
      fg: '#754E35',
      accent: '#AA9483',
      white: '#FFFFFF',
      ink: '#413A36',
    },
    dark: {
      bg: '#2C2929',
      fg: '#C6B6A9',
      accent: '#73655B',
      white: '#36312F',
      ink: '#E9E1D9',
    },
  },
  plum: {
    light: {
      bg: '#EEDFE9',
      fg: '#854281',
      accent: '#C294BA',
      white: '#FFFFFF',
      ink: '#512A4D',
    },
    dark: {
      bg: '#342136',
      fg: '#D5B5CF',
      accent: '#846180',
      white: '#422541',
      ink: '#EEDFE9',
    },
  },
} as const;

export type VocationalPalette = keyof typeof vocationalIconPalettes;
