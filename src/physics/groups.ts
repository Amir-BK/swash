/** Collision groups: who meets whom. Rapier packs memberships into the upper and the filter into the lower 16 bits. */
const FIXED = 1, HEAVY = 2, LIGHT = 4, HELD = 8, VISITOR = 16, FEELER = 32, ALL = 0xffff;
const pack = (member: number, meets: number): number => ((member << 16) | meets) >>> 0;

export const GROUPS = {
  fixed: pack(FIXED, ALL),
  /** Stones too heavy to be kicked aside; they block the visitor. */
  heavy: pack(HEAVY, FIXED | HEAVY | LIGHT | HELD | FEELER),
  light: pack(LIGHT, FIXED | HEAVY | LIGHT | HELD | VISITOR | FEELER),
  /**
   * The bucket set down: light, but the visitor's capsule passes it, which would knock even a full one flying
   * from above its middle. The visitor's foot pushes it instead, low and gently (Visitor.nudge).
   */
  pail: pack(LIGHT, FIXED | HEAVY | LIGHT | HELD | FEELER),
  /** Carried or just thrown: ignores the person who holds it. */
  held: pack(HELD, FIXED | HEAVY | LIGHT | FEELER),
  /** Moving capsule that light things bounce off. */
  visitor: pack(VISITOR, LIGHT),
  /** Query that finds what stops the visitor. */
  feeler: pack(FEELER, FIXED | HEAVY),
  /** Query for light things at the visitor's feet. */
  feet: pack(FEELER, LIGHT),
  /** Pointer rays: everything that can be seen. */
  pick: pack(FEELER, FIXED | HEAVY | LIGHT | HELD),
  none: 0,
} as const;

/** Bodies below this mass are pushed aside instead of blocking the visitor, kg. */
export const LIGHT_MASS = 3;
