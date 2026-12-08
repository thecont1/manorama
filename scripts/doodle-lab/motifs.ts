export type Motif = {
  id: string;
  name: string;
  family: 'camera' | 'darkroom' | 'seeing' | 'wandering' | 'marks';
  width: number;
  height: number;
  paths: string[];
};

export const motifs: Motif[] = [
  // Cameras have different silhouettes, not just different buttons.
  {
    id: 'rangefinder', name: 'The everyday rangefinder', family: 'camera', width: 68, height: 48,
    paths: [
      'M11 11 L56 10 Q62 10 62 16 L63 38 Q63 44 56 44 L11 45 Q5 45 5 39 L5 18 Q5 12 11 11 Z',
      'M6 22 Q18 20 28 21 M53 20 L62 20 M13 11 L13 5 Q18 3 23 5 L23 11 M45 10 L46 5 L53 5 L54 10',
      'M30 32 C29 17 52 16 53 31 C55 47 31 48 30 32 Z',
      'M35 32 C34 22 48 21 48 31 C49 41 35 41 35 32 Z M38 28 Q40 25 43 26',
      'M10 15 L22 15 L22 20 L10 20 Z M10 28 L10 37',
      'M5 24 Q1 23 2 29 L5 30 M63 23 Q67 23 66 29 L63 30',
    ],
  },
  {
    id: 'instant-print', name: 'A print on its way out', family: 'camera', width: 58, height: 70,
    paths: [
      'M4 34 L10 9 Q11 4 16 4 L43 4 Q48 4 49 9 L54 34 L52 40 Q51 43 46 43 M13 43 L9 43 Q5 43 4 39 L4 34',
      'M4 34 Q27 37 54 34 M10 40 L49 40',
      'M21 23 C20 11 39 11 39 23 C39 36 21 35 21 23 Z M26 23 C26 17 34 17 34 23 C34 29 26 29 26 23 Z',
      'M13 9 L22 9 L22 14 L12 14 Z M45 23 L47 23',
      'M14 41 L12 65 Q27 68 44 66 L45 41 M18 47 L40 47 L39 59 L17 58 Z',
      'M18 56 L24 51 L30 56 L34 53 L39 57',
    ],
  },
  {
    id: 'twin-lens', name: 'Waist-level twin lens', family: 'camera', width: 44, height: 72,
    paths: [
      'M9 16 L6 4 Q21 2 37 4 L34 16 M10 7 L14 13 L30 13 L33 7',
      'M9 16 Q6 16 6 21 L7 65 Q7 69 12 69 L33 68 Q38 68 38 63 L37 20 Q37 16 33 16 Z',
      'M14 27 C14 17 30 17 30 27 C30 37 14 37 14 27 Z M18 27 C18 22 26 22 26 27 C26 32 18 32 18 27 Z',
      'M12 50 C11 36 33 36 33 50 C34 64 12 64 12 50 Z M17 50 C17 42 28 42 28 50 C28 58 17 58 17 50 Z',
      'M8 37 L35 36 M14 64 L29 64 M38 31 Q43 30 42 37 L38 38',
    ],
  },
  {
    id: 'bellows-camera', name: 'The folding field camera', family: 'camera', width: 76, height: 62,
    paths: [
      'M7 5 L22 7 L21 42 L5 40 Z M11 11 L16 12 L15 35 L10 34 Z',
      'M22 12 L49 19 M21 38 L49 43 M27 14 L25 37 L32 40 L33 16 L38 18 L37 41 L43 42 L44 19',
      'M50 16 L59 18 L59 46 L48 45 Z M60 23 L67 24 C74 24 74 39 67 40 L60 40',
      'M66 25 C61 25 61 39 67 39 C72 39 72 25 66 25 Z',
      'M11 44 L63 49 L62 53 L10 48 Z M34 51 L27 59 M40 52 L46 59',
      'M4 14 L2 14 L2 31 L5 32',
    ],
  },
  {
    id: 'photographer', name: 'One eye behind the camera', family: 'camera', width: 68, height: 72,
    paths: [
      'M20 26 C18 21 17 17 20 12 C18 6 26 2 31 5 C36 1 44 3 46 8 C54 8 55 18 51 25 M24 13 Q31 16 38 10 Q43 16 49 15',
      'M22 28 L29 27 L31 23 L40 23 L43 27 L49 28 Q52 28 52 32 L51 46 Q37 49 20 46 L19 33 Q19 29 22 28 Z',
      'M29 38 C29 27 45 27 45 38 C45 49 29 49 29 38 Z M33 38 C33 32 41 32 41 38 C41 44 33 44 33 38 Z',
      'M44 21 Q47 19 50 21 M22 32 L26 32',
      'M19 31 C14 25 10 29 12 34 L16 39 M12 34 C6 34 9 43 15 48 L20 47 M52 32 C57 26 61 29 58 36 L54 40 M59 35 C64 36 61 45 55 48 L51 46',
      'M26 51 Q34 59 43 51 M25 57 C15 58 7 62 3 69 M44 57 C54 58 61 63 65 68',
      'M20 48 C20 70 49 71 51 49',
    ],
  },
  {
    id: 'aperture', name: 'Six quiet shutter blades', family: 'camera', width: 52, height: 52,
    paths: [
      'M26 3 C39 2 49 13 49 26 C50 39 39 50 26 49 C12 50 2 39 3 26 C2 13 13 3 26 3 Z',
      'M20 16 L32 16 L38 26 L32 36 L20 36 L14 26 Z',
      'M32 16 L46 16 M38 26 L45 38 M32 36 L25 49 M20 36 L6 36 M14 26 L7 14 M20 16 L27 3',
    ],
  },
  {
    id: 'light-meter', name: 'A pocketful of light', family: 'camera', width: 36, height: 64,
    paths: [
      'M11 16 L11 10 C11 1 26 1 26 10 L26 16 M8 17 Q18 14 29 18 L31 52 Q31 60 22 61 L13 60 Q6 59 6 51 L5 24 Q5 19 8 17 Z',
      'M10 31 C8 17 28 16 28 31 Z M18 29 L24 22 M13 24 L15 25 M19 21 L19 23',
      'M12 45 C11 36 25 35 25 45 C26 54 12 55 12 45 Z M18 40 L18 45 L22 47',
      'M12 60 C3 63 1 57 3 49',
    ],
  },

  // Darkroom rituals: unspooling, making, choosing, drying.
  {
    id: 'film-ribbon', name: 'The escaped last frame', family: 'darkroom', width: 78, height: 48,
    paths: [
      'M4 10 C4 4 24 4 24 10 L24 38 C24 45 4 44 4 38 Z M4 10 C4 16 24 16 24 10',
      'M10 6 L10 3 L18 3 L18 6 M9 21 L9 33 M19 17 L19 35',
      'M24 15 C36 8 43 13 53 21 C62 28 69 29 75 23 L75 38 C65 44 56 37 47 31 C37 24 31 23 24 30',
      'M30 17 Q36 15 41 18 L41 25 Q36 22 30 23 Z M48 22 L58 29 L58 35 L48 28 Z',
      'M29 13 L32 12 M44 16 L47 18 M61 27 L64 28 M29 27 L32 27 M44 31 L47 33 M65 39 L69 39',
    ],
  },
  {
    id: 'enlarger', name: 'A small pool of darkroom light', family: 'darkroom', width: 54, height: 76,
    paths: [
      'M15 8 Q27 1 39 8 L41 22 Q27 25 13 22 Z M17 8 Q27 12 37 8',
      'M20 25 L20 29 L36 29 L36 25 M23 29 L23 34 L33 34 L33 29',
      'M42 16 L46 16 M46 5 L49 5 L49 66 M46 19 L46 64 M49 28 C54 26 54 34 49 33',
      'M23 38 L14 54 M33 38 L40 54',
      'M14 59 L35 58 L41 64 L10 65 Z M7 65 L3 71 Q2 73 6 73 L48 73 Q52 73 51 70 L48 65',
    ],
  },
  {
    id: 'contact-sheet', name: 'The keeper on the contact sheet', family: 'darkroom', width: 58, height: 66,
    paths: [
      'M6 3 L53 5 L51 63 L3 61 Z',
      'M10 10 L46 11 L46 23 L9 22 Z M28 11 L28 22 M9 28 L46 29 L45 41 L8 40 Z M27 29 L27 40 M8 46 L45 47 L44 57 L7 56 Z M26 47 L26 56',
      'M12 19 L17 14 L22 19 M33 19 Q37 13 42 19 M13 36 Q17 29 21 36 M33 38 L37 32 L42 37',
      'M12 51 L21 52 M33 54 Q36 47 40 53',
      'M31 26 C50 20 55 43 40 45 C25 47 24 30 33 26',
      'M5 15 L7 15 M49 17 L51 17 M4 34 L6 34 M48 51 L50 51',
    ],
  },
  {
    id: 'print-tongs', name: 'Tongs beside the wash', family: 'darkroom', width: 26, height: 68,
    paths: [
      'M7 64 C4 64 2 61 3 58 L7 11 C7 1 18 1 19 11 L23 59 Q24 63 20 64 L17 58 L13 18 L10 57 L10 62 Q10 65 7 64 Z',
      'M4 57 L10 57 M17 57 L22 57 M11 9 Q13 6 15 9',
    ],
  },
  {
    id: 'developing-tray', name: 'An image coming into view', family: 'darkroom', width: 68, height: 44,
    paths: [
      'M12 4 L56 4 Q60 4 61 8 L65 31 Q67 36 61 37 L8 38 Q2 38 3 33 L8 9 Q9 4 12 4 Z',
      'M3 35 L5 41 L62 40 L65 35 M13 11 L55 11 M9 29 L11 19 M59 20 L61 29',
      'M21 13 L49 17 L45 29 L17 25 Z M24 23 L30 18 L34 23 L39 21 L44 26',
      'M10 32 Q17 29 25 32 M43 33 Q51 35 58 32',
    ],
  },
  {
    id: 'drying-prints', name: 'Two photographs on the line', family: 'darkroom', width: 80, height: 50,
    paths: [
      'M2 8 C26 19 56 1 78 7',
      'M17 12 L21 12 L21 22 L17 22 Z M54 8 L58 8 L57 19 L53 19 Z',
      'M16 20 L8 21 L10 46 L33 44 L31 19 L23 20 M52 17 L44 17 L42 40 L66 43 L68 20 L59 19',
      'M14 36 L20 28 L28 36 M15 40 L28 39 M14 27 L16 26',
      'M53 35 L54 24 M54 27 Q49 22 47 26 M54 26 Q59 22 63 28 M49 36 Q55 33 61 37',
    ],
  },
  {
    id: 'loupe', name: 'A closer look at the negative', family: 'darkroom', width: 48, height: 52,
    paths: [
      'M14 10 C13 3 32 3 33 10 C34 17 14 17 14 10 Z M19 10 Q24 7 28 10',
      'M14 12 L10 35 M33 12 L38 37 M15 22 L13 32 M32 24 L34 33',
      'M11 35 C3 36 3 43 11 46 C20 51 37 51 42 44 C46 38 36 34 31 35 M10 39 C15 46 33 47 39 41',
      'M35 20 C47 20 46 3 36 3',
    ],
  },

  // What catches the eye between photographs.
  {
    id: 'hand-held-photo', name: 'Passing a photograph to a friend', family: 'seeing', width: 54, height: 76,
    paths: [
      'M26 40 L10 38 L10 4 L48 7 L45 41 L38 40',
      'M16 12 L41 14 L39 31 L16 29 Z M17 26 L24 19 L30 25 L34 22 L39 27',
      'M28 44 C25 38 25 31 29 30 C32 29 34 33 35 37 L38 42 C42 44 47 46 47 52 L44 72',
      'M21 72 L22 58 C15 52 11 49 8 41 C7 37 10 35 12 38 L18 45 M17 45 L20 49 M22 44 L25 48',
      'M45 28 C52 25 53 33 47 36 M45 37 C53 34 54 42 48 44 M31 60 Q36 57 36 52',
    ],
  },
  {
    id: 'observant-eye', name: 'Learning to look', family: 'seeing', width: 68, height: 36,
    paths: [
      'M3 19 C18 1 41 1 64 16 C48 33 23 35 3 19 Z',
      'M25 9 C18 18 25 29 34 28 C45 28 49 16 41 8 M30 18 C30 12 39 12 39 18 C39 25 30 25 30 18 Z',
      'M13 5 C28 1 43 2 54 7 M17 31 Q33 35 48 30',
      'M7 15 L4 10 M56 11 L60 6 M61 14 L65 11',
    ],
  },
  {
    id: 'cat-window', name: 'The cat knows this window', family: 'seeing', width: 56, height: 72,
    paths: [
      'M7 63 L7 24 C7 0 48 0 48 24 L48 62 M8 24 L47 24 M28 6 L28 23',
      'M24 62 C17 56 20 46 25 41 L24 30 L31 35 Q36 33 39 35 L45 29 L44 43 C48 50 44 57 44 62',
      'M24 60 C13 61 11 49 17 48 C22 48 20 54 17 53 M35 49 Q32 55 34 61',
      'M3 64 C16 65 43 62 52 64 L52 68 L3 68 Z',
      'M11 14 C17 20 17 31 11 37 M11 38 L13 58',
    ],
  },
  {
    id: 'shuttered-balcony', name: 'A balcony left open', family: 'seeing', width: 70, height: 68,
    paths: [
      'M22 47 L22 20 C22 2 49 2 49 20 L49 47 M37 8 L37 48',
      'M10 15 L21 11 L21 46 L10 50 Z M50 11 L62 16 L62 50 L50 45 Z',
      'M13 23 L18 21 M13 31 L18 29 M13 40 L18 38 M53 22 L59 25 M53 30 L59 33 M53 39 L59 42',
      'M27 11 C36 23 20 30 29 44',
      'M4 47 Q34 55 66 47 L63 62 Q35 68 7 61 Z M14 51 L15 62 M26 53 L26 64 M40 54 L40 65 M54 51 L53 63',
    ],
  },
  {
    id: 'rooftops', name: 'Rooftops with a listening aerial', family: 'seeing', width: 80, height: 50,
    paths: [
      'M3 45 L3 27 L16 18 L27 26 L27 34 L34 34 L34 16 L44 7 L54 16 L54 25 L62 25 L62 19 L75 19 L75 45',
      'M12 20 L12 10 L18 10 L18 19 M41 9 L41 3 L46 3 L46 9',
      'M8 33 L14 33 L14 40 L8 40 M20 34 L20 43 M40 22 L47 22 L47 29 L40 29 Z M42 44 L42 36 L48 36 L48 44',
      'M67 28 L70 28 M66 36 L71 36 M67 18 L66 6 M60 9 L72 8 M62 4 L66 6 L70 3',
      'M2 47 Q35 44 78 46',
    ],
  },
  {
    id: 'mountain-sunrise', name: 'Up before the mountains', family: 'seeing', width: 78, height: 48,
    paths: [
      'M3 41 L23 18 L44 41 M35 32 L52 17 L75 42',
      'M15 28 L22 29 L25 24 L32 28 M45 24 L51 27 L55 22 L61 28',
      'M30 16 C26 1 51 1 47 16 M38 2 L38 1 M25 8 L21 5 M52 8 L56 5',
      'M3 45 C24 41 54 47 74 43',
    ],
  },
  {
    id: 'leaning-palm', name: 'A palm leaning into the breeze', family: 'seeing', width: 58, height: 78,
    paths: [
      'M23 72 C32 54 33 36 31 24 M32 73 C37 54 37 35 33 24',
      'M31 21 C24 8 31 2 37 3 C31 9 34 15 33 21',
      'M32 22 C17 10 5 13 3 27 C12 20 20 20 31 23 M32 24 C15 21 9 32 10 44 C17 33 24 27 32 24',
      'M33 22 C40 8 51 10 55 22 C48 17 39 19 33 22 M34 24 C51 23 58 36 54 46 C48 33 41 29 34 24',
      'M33 36 L36 37 M32 47 L35 49 M29 59 L33 61 M10 75 Q27 70 48 74',
    ],
  },
  {
    id: 'botanical-sprig', name: 'A stem from the roadside', family: 'seeing', width: 38, height: 70,
    paths: [
      'M9 67 C17 47 21 25 30 5',
      'M16 48 C2 46 1 36 4 34 C14 35 17 41 16 48 Z M19 39 C29 39 36 31 34 25 C25 25 20 29 19 39 Z',
      'M23 26 C11 25 9 17 12 11 C21 13 24 17 23 26 Z M27 14 C26 6 31 1 35 3 C36 8 33 12 27 14 Z',
      'M12 57 C21 60 30 53 30 47 C20 47 15 49 12 57 Z',
    ],
  },
  {
    id: 'swift-in-flight', name: 'A swift changing direction', family: 'seeing', width: 64, height: 42,
    paths: [
      'M3 28 L22 19 C16 13 12 6 13 3 C25 6 33 13 37 18 C43 11 51 10 56 13 L61 13 L56 17 C52 24 45 28 36 28 L19 39 L25 28 L3 32 L13 26',
      'M18 10 Q26 20 34 23 M27 27 Q36 24 42 25 M51 15 L52 15',
    ],
  },
  {
    id: 'crescent', name: 'The moon on the walk home', family: 'seeing', width: 40, height: 56,
    paths: [
      'M30 3 C8 2 1 24 9 41 C14 52 27 55 36 47 C17 46 13 17 30 3 Z',
      'M9 22 Q5 25 8 28 M15 40 Q16 44 20 42 M15 12 L17 10',
      'M33 21 Q33 25 37 26 Q33 27 32 31 Q31 27 28 26 Q32 25 33 21 Z',
    ],
  },
  {
    id: 'passing-clouds', name: 'Clouds refusing to pose', family: 'seeing', width: 76, height: 40,
    paths: [
      'M9 28 C1 30 1 16 11 17 C11 5 28 2 32 14 C40 7 50 12 50 21 C66 15 73 28 65 32 C53 37 17 35 9 28 Z',
      'M11 17 Q18 16 20 22 M46 29 Q53 26 58 29',
      'M49 7 C51 1 62 1 65 7 C72 4 76 12 70 14',
    ],
  },
  {
    id: 'night-moth', name: 'A visitor to the darkroom lamp', family: 'seeing', width: 60, height: 54,
    paths: [
      'M28 13 C25 25 26 40 30 46 C34 38 34 25 32 13 M29 13 Q22 3 18 4 M31 13 Q36 2 42 3',
      'M27 19 C18 7 5 8 3 14 C3 25 7 32 17 32 C8 34 11 44 17 49 C23 50 27 39 28 32',
      'M33 18 C43 6 54 8 57 16 C56 27 50 32 43 32 C51 35 48 46 43 51 C37 49 34 39 32 32',
      'M12 20 C12 15 19 15 20 21 C20 26 12 26 12 20 Z M40 21 C40 16 47 16 48 21 C48 27 40 27 40 21 Z',
      'M18 39 L22 36 M39 37 L43 41',
    ],
  },
  {
    id: 'laundry-day', name: 'Laundry dancing above the street', family: 'seeing', width: 78, height: 50,
    paths: [
      'M2 8 C25 19 52 14 76 3 M14 12 L14 20 M63 8 L63 17',
      'M14 17 L21 20 Q24 23 27 18 L36 23 L31 30 L28 28 L27 44 L12 42 L15 27 L11 29 L6 22 Z',
      'M17 36 Q21 39 27 37 M16 20 Q18 23 18 27',
      'M46 17 L65 13 L68 39 Q61 45 50 41 Z M51 21 C57 26 52 34 57 38 M61 19 L64 35',
    ],
  },
  {
    id: 'open-archway', name: 'A door into another afternoon', family: 'seeing', width: 48, height: 72,
    paths: [
      'M4 64 L4 27 C4 1 44 1 44 27 L44 64 M11 62 L11 28 C11 9 37 9 37 28 L37 62',
      'M16 20 L29 27 L29 61 L16 54 Z M24 40 L24 43',
      'M4 28 L10 28 M38 28 L44 28 M5 45 L10 45 M38 45 L43 45 M14 9 L17 15 M32 9 L29 15',
      'M7 63 L41 63 M3 68 Q24 67 45 68',
    ],
  },
  {
    id: 'water-lily', name: 'A still corner of the pond', family: 'seeing', width: 64, height: 54,
    paths: [
      'M32 29 C18 21 20 12 20 10 C26 13 29 17 32 22 C32 12 38 6 40 4 C43 15 39 26 32 29',
      'M32 29 C17 30 9 24 8 17 C20 17 28 19 32 29 Z M32 29 C40 19 49 18 54 20 C51 28 43 31 32 29 Z',
      'M27 34 C3 29 1 43 19 47 C36 52 58 45 59 38 C53 31 45 33 38 34 L32 40 Z',
      'M3 49 L12 50 M47 50 Q54 51 61 47',
    ],
  },
  {
    id: 'profile', name: 'A face in passing', family: 'seeing', width: 46, height: 64,
    paths: [
      'M5 61 C12 57 16 54 17 45 C11 40 7 30 10 19 C13 5 28 1 35 11 C38 16 34 22 37 28 L42 34 Q43 37 36 37 L35 44 Q33 49 27 48 L26 56 L38 61',
      'M11 28 C8 9 22 1 34 8 M12 22 C20 20 27 13 28 8 M13 28 C9 25 9 35 15 35',
      'M29 27 Q32 25 34 27 M31 41 L36 41 M19 46 Q23 49 27 48',
    ],
  },

  // Walks, pauses and small journeys, with long and low silhouettes for packing.
  {
    id: 'bicycle', name: 'The bicycle by the wall', family: 'wandering', width: 80, height: 54,
    paths: [
      'M4 38 C4 20 30 20 30 38 C30 54 3 54 4 38 Z M51 38 C50 20 77 20 77 38 C78 54 51 54 51 38 Z',
      'M17 38 L28 18 L38 38 Z M28 18 L53 18 L38 38 M53 18 L64 38',
      'M53 18 L50 9 Q49 5 56 6 L61 7 M28 18 L26 15 M22 15 L33 15',
      'M35 38 C35 34 41 34 41 38 C41 42 35 42 35 38 Z M41 38 L46 41 L50 41',
      'M5 21 L21 21 L24 26',
    ],
  },
  {
    id: 'umbrella', name: 'Waiting out the shower', family: 'wandering', width: 58, height: 70,
    paths: [
      'M3 30 C11 2 45 2 55 26 C49 21 45 25 43 29 C39 24 32 27 30 32 C25 28 18 30 17 34 C12 30 7 32 3 30 Z',
      'M31 9 C23 12 18 23 17 34 M31 9 C39 13 44 20 43 29 M30 3 L31 8',
      'M32 32 L34 56 C35 68 20 68 20 58',
      'M7 42 L4 49 M50 38 L47 45',
    ],
  },
  {
    id: 'paper-plane', name: 'A message taking the long way', family: 'wandering', width: 68, height: 44,
    paths: [
      'M3 19 L64 3 L46 41 L32 29 L22 37 L23 26 Z',
      'M3 19 L23 26 L64 3 L32 29 L22 37',
    ],
  },
  {
    id: 'coffee-pause', name: 'Coffee before the next roll', family: 'wandering', width: 58, height: 58,
    paths: [
      'M12 23 C12 16 44 16 44 23 C44 30 12 29 12 23 Z M16 24 Q28 20 39 24',
      'M12 24 C13 52 42 52 44 24 M44 26 C57 21 58 40 43 39',
      'M14 45 C5 45 2 47 3 50 C6 57 51 57 54 49 Q53 46 44 45',
      'M23 14 C14 7 29 8 24 2 M33 13 C39 8 30 7 35 2',
    ],
  },
  {
    id: 'postcard', name: 'Wish you could see this', family: 'wandering', width: 68, height: 48,
    paths: [
      'M4 8 L60 3 L65 40 L8 45 Z M33 10 L36 37',
      'M47 10 L56 9 L57 17 L48 18 Z M51 13 L53 13',
      'M40 22 C45 18 51 25 58 21 M41 28 L56 26 M41 34 L51 32',
      'M11 30 L19 19 L29 28 M12 35 L28 33 M12 17 C9 14 14 11 16 14 C18 17 14 19 12 17 Z',
    ],
  },
  {
    id: 'train-window', name: 'Watching the landscape move', family: 'wandering', width: 68, height: 62,
    paths: [
      'M10 3 L57 4 Q64 5 64 13 L63 48 Q63 54 57 54 L10 55 Q3 55 3 48 L4 12 Q4 3 10 3 Z',
      'M15 10 L53 11 Q58 11 58 16 L57 44 L10 45 L11 16 Q11 10 15 10 Z',
      'M11 35 L22 25 L32 35 L40 29 L57 37 M11 40 Q33 37 57 41',
      'M41 21 C41 15 49 15 49 21 C49 27 41 27 41 21 Z M20 14 L14 20 M27 14 L15 26',
      'M29 49 L39 49 M2 57 L66 57 L65 60 L3 60',
    ],
  },
  {
    id: 'walking-shoe', name: 'One more street on foot', family: 'wandering', width: 72, height: 44,
    paths: [
      'M5 7 C13 12 17 10 22 3 L34 15 C44 21 48 25 58 26 C69 26 71 32 68 38 C49 43 25 39 6 38 Q2 36 3 28 Z',
      'M5 7 C12 21 22 16 24 7 M3 31 C25 34 52 38 69 32',
      'M27 13 L21 20 M33 17 L27 24 M40 22 L34 27 M54 26 Q49 30 51 34',
      'M10 23 Q11 30 19 29 L23 27 M6 38 L7 41 L63 41 L68 38',
    ],
  },
  {
    id: 'little-sailboat', name: 'A sail across the bay', family: 'wandering', width: 66, height: 58,
    paths: [
      'M34 3 L35 41 M35 4 L47 6 L35 10',
      'M30 8 C20 18 14 29 7 35 L30 33 Z M38 12 C41 22 48 31 56 34 L38 35 Z',
      'M5 41 C23 44 44 44 60 40 C54 49 17 54 5 41 Z',
      'M2 54 C8 49 13 58 20 53 C27 49 33 58 40 53 C47 49 53 57 63 52',
    ],
  },
  {
    id: 'market-basket', name: 'A stop at the morning market', family: 'wandering', width: 60, height: 60,
    paths: [
      'M12 28 C7 2 50 2 49 28 M5 30 Q30 38 55 30 L49 52 Q31 58 11 52 Z',
      'M13 29 C8 21 9 12 18 12 Q21 12 22 15 C28 9 36 15 31 25 L29 32 M22 15 L23 9',
      'M33 29 C31 17 47 15 49 27 M44 18 C51 16 58 9 56 4 C48 6 45 12 44 18 Z M43 18 C38 12 39 5 43 3 C47 7 46 12 43 18 Z',
      'M17 36 L20 54 M30 37 L30 55 M43 36 L41 54 M9 43 Q31 49 52 43',
    ],
  },
  {
    id: 'park-bench', name: 'A bench for watching the world', family: 'wandering', width: 76, height: 52,
    paths: [
      'M9 5 C24 7 48 3 63 6 L65 23 L10 23 Z M10 13 Q37 15 64 13',
      'M5 29 L68 27 L73 34 L3 37 Z M11 37 L8 49 M65 35 L68 49 M15 24 L16 29 M59 24 L60 28',
      'M3 28 C1 19 4 16 8 18 L14 20 M68 23 C74 15 75 27 70 30 M15 43 L60 41',
    ],
  },

  // Small marks are deliberately much smaller source drawings, not shrunken scenes.
  {
    id: 'sparkle', name: 'A glint', family: 'marks', width: 14, height: 18,
    paths: ['M7 1 C8 6 9 8 13 9 C9 10 8 12 7 17 C6 12 5 10 1 9 C5 8 6 6 7 1 Z'],
  },
  {
    id: 'swoosh', name: 'A little gust', family: 'marks', width: 20, height: 10,
    paths: ['M2 8 C7 2 13 1 18 3 M12 8 Q15 5 18 6'],
  },
  {
    id: 'footprint', name: 'A small trace', family: 'marks', width: 10, height: 18,
    paths: ['M4 2 C8 1 10 5 7 10 L3 10 C1 7 1 3 4 2 Z M3 13 L7 13 L7 16 Q5 18 3 16 Z'],
  },
  {
    id: 'loose-leaf', name: 'A leaf in the margin', family: 'marks', width: 16, height: 18,
    paths: ['M2 16 C1 8 5 1 14 2 C16 10 10 17 2 16 Z M2 16 L11 5'],
  },
  {
    id: 'exposure-ticks', name: 'Three light ticks', family: 'marks', width: 18, height: 14,
    paths: ['M2 11 L5 7 M8 8 L8 2 M12 9 L16 5'],
  },
  {
    id: 'dust-specks', name: 'A few silver grains', family: 'marks', width: 12, height: 12,
    paths: ['M2 3 L3 3 M9 2 L9 3 M6 8 L7 9 M2 10 L2.5 10'],
  },
  {
    id: 'pencil-curl', name: 'A wandering pencil', family: 'marks', width: 20, height: 14,
    paths: ['M2 10 C6 1 17 1 17 7 C17 12 11 13 10 8 C10 5 14 4 15 6'],
  },
  {
    id: 'raindrop', name: 'One drop', family: 'marks', width: 10, height: 16,
    paths: ['M5 1 C5 6 1 7 1 11 C1 16 9 16 9 11 C9 8 6 5 5 1 Z'],
  },
  {
    id: 'comet', name: 'A passing bright thing', family: 'marks', width: 20, height: 12,
    paths: ['M2 10 L8 5 M7 10 L10 7 M15 2 L16 4 L19 5 L16 6 L15 9 L14 6 L11 5 L14 4 Z'],
  },
  {
    id: 'focus-corners', name: 'An almost invisible frame', family: 'marks', width: 18, height: 16,
    paths: ['M2 6 L2 2 L6 2 M12 2 L16 2 L16 6 M16 10 L16 14 L12 14 M6 14 L2 14 L2 10'],
  },
];
