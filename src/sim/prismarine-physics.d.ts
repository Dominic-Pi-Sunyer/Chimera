declare module 'prismarine-physics' {
  export function Physics(mcData: unknown, world: unknown): {
    simulatePlayer(state: PlayerState, world: unknown): PlayerState
  }
  export class PlayerState {
    constructor(bot: unknown, control: Record<string, boolean>)
    apply(bot: unknown): void
  }
}
