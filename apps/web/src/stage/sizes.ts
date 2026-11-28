// Design sizes for each scene, in stage pixels: the wide design, and the
// compact design used below a 560px column. index.tsx reserves this box before
// a scene loads, so nothing shifts when it arrives. Every scene draws its window
// whole, inside a gutter of 20px (wide) or 14px (compact): no bleed, no crop.
export const SIZES = {
  HomeStage: { wide: { w: 720, h: 370 }, compact: { w: 358, h: 280 } },
  ApprovalsStage: { wide: { w: 600, h: 360 }, compact: { w: 358, h: 314 } },
  ChatStage: { wide: { w: 640, h: 340 }, compact: { w: 358, h: 322 } },
  MailStage: { wide: { w: 720, h: 406 }, compact: { w: 358, h: 348 } },
  AgentsStage: { wide: { w: 640, h: 412 }, compact: { w: 358, h: 344 } },
} as const;
