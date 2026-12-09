/**
 * Coordinates mid-run steering messages (injected right after the current tool batch)
 * and post-run follow-up prompts (held until the current agent run settles).
 */
export class AgentRunQueue {
  private steering: string[] = [];
  private followUps: string[] = [];

  steer(message: string): void {
    const trimmed = message.trim();
    if (!trimmed) return;
    this.steering.push(trimmed);
  }

  followUp(message: string): void {
    const trimmed = message.trim();
    if (!trimmed) return;
    this.followUps.push(trimmed);
  }

  consumeSteering(): string[] {
    if (this.steering.length === 0) return [];
    const batch = this.steering;
    this.steering = [];
    return batch;
  }

  consumeNextFollowUp(): string | undefined {
    return this.followUps.shift();
  }

  hasSteering(): boolean {
    return this.steering.length > 0;
  }

  hasFollowUps(): boolean {
    return this.followUps.length > 0;
  }

  get steeringCount(): number {
    return this.steering.length;
  }

  get followUpCount(): number {
    return this.followUps.length;
  }

  clearSteering(): void {
    this.steering = [];
  }

  clearFollowUps(): void {
    this.followUps = [];
  }

  clearAll(): void {
    this.steering = [];
    this.followUps = [];
  }
}
