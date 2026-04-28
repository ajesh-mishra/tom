import { ChangeDetectionStrategy, Component, OnDestroy, computed, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ReactiveFormsModule, Validators, NonNullableFormBuilder } from '@angular/forms';

type BreathingPhase = 'inhale' | 'holdInhale' | 'exhale' | 'holdExhale';
type PromptMode = 'standard' | 'recovery';
type PresetKey = '4784' | '4444' | '4040' | 'kumbhaka' | 'kapalabhati' | 'tummo';

type BreathingConfig = {
  repetitions: number;
  totalDuration: number;
  phases: Record<BreathingPhase, number>;
};

@Component({
  selector: 'app-root',
  imports: [ReactiveFormsModule],
  templateUrl: './app.html',
  styleUrls: ['./app.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App implements OnDestroy {
  private readonly interRepetitionBreakSeconds = 30;
  private readonly presetOrder: PresetKey[] = ['4784', '4444', '4040', 'kumbhaka', 'kapalabhati', 'tummo'];
  private readonly handleFullscreenChange = () => {
    if (typeof document === 'undefined') {
      return;
    }
    this.isFullscreen.set(Boolean(document.fullscreenElement));
  };
  private readonly formBuilder = inject(NonNullableFormBuilder);
  private readonly phaseOrder: BreathingPhase[] = ['inhale', 'holdInhale', 'exhale', 'holdExhale'];
  private readonly standardPhaseLabels: Record<BreathingPhase, string> = {
    inhale: 'Inhale',
    holdInhale: 'Hold',
    exhale: 'Exhale',
    holdExhale: 'Hold',
  };
  private readonly recoveryPhaseLabels: Record<BreathingPhase, string> = {
    inhale: 'Start',
    holdInhale: 'Hold out',
    exhale: 'Start',
    holdExhale: 'Hold in',
  };
  private phaseIndex = 0;
  private timerId: ReturnType<typeof setInterval> | null = null;
  private audioContext: AudioContext | null = null;

  readonly configForm = this.formBuilder.group({
    repetitions: this.formBuilder.control(30, [Validators.required, Validators.min(1)]),
    inhaleMinutes: this.formBuilder.control(0, [Validators.required, Validators.min(0)]),
    inhaleSeconds: this.formBuilder.control(4, [Validators.required, Validators.min(0), Validators.max(59)]),
    holdInhaleMinutes: this.formBuilder.control(0, [Validators.required, Validators.min(0)]),
    holdInhaleSeconds: this.formBuilder.control(7, [Validators.required, Validators.min(0), Validators.max(59)]),
    exhaleMinutes: this.formBuilder.control(0, [Validators.required, Validators.min(0)]),
    exhaleSeconds: this.formBuilder.control(8, [Validators.required, Validators.min(0), Validators.max(59)]),
    holdExhaleMinutes: this.formBuilder.control(0, [Validators.required, Validators.min(0)]),
    holdExhaleSeconds: this.formBuilder.control(4, [Validators.required, Validators.min(0), Validators.max(59)]),
    voicePrompts: this.formBuilder.control(true),
  });

  private readonly formValues = toSignal(this.configForm.valueChanges, {
    initialValue: this.configForm.getRawValue(),
  });

  readonly isRunning = signal(false);
  readonly isCompleted = signal(false);
  readonly isSettingsOpen = signal(false);
  readonly isFullscreen = signal(false);
  readonly selectedPresetKey = signal<PresetKey>('4784');
  readonly selectedPresetLabel = signal('Calm (4-7-8-4)');
  readonly promptMode = signal<PromptMode>('standard');
  readonly isInterRepetitionBreak = signal(false);
  readonly currentPhase = signal<BreathingPhase | null>(null);
  readonly secondsRemaining = signal(0);
  readonly elapsedSeconds = signal(0);
  readonly activePhaseDuration = signal(0);
  readonly formError = signal<string | null>(null);

  readonly currentPhaseLabel = computed(() => {
    if (this.isInterRepetitionBreak()) {
      return 'Break';
    }
    const phase = this.currentPhase();
    return phase ? this.phaseLabelFor(phase) : 'Ready';
  });

  readonly cycleDuration = computed(() => {
    const phases = this.phaseDurationsFromValues(this.formValues());
    return phases.inhale + phases.holdInhale + phases.exhale + phases.holdExhale;
  });

  readonly totalRepetitions = computed(
    () => this.formValues().repetitions ?? this.configForm.controls.repetitions.value,
  );

  readonly totalDuration = computed(() => this.totalRepetitions() * this.cycleDuration());

  readonly completedRepetitions = computed(() => {
    const cycleSeconds = this.cycleDuration();
    if (cycleSeconds <= 0) {
      return 0;
    }

    return Math.min(this.totalRepetitions(), Math.floor(this.elapsedSeconds() / cycleSeconds));
  });

  readonly repetitionsRemaining = computed(() => Math.max(0, this.totalRepetitions() - this.completedRepetitions()));

  readonly progressPercent = computed(() => {
    const total = this.totalDuration();
    if (total <= 0) {
      return 0;
    }
    return Math.min(100, Math.round((this.elapsedSeconds() / total) * 100));
  });

  readonly statusMessage = computed(() => {
    if (this.formError()) {
      return this.formError() ?? '';
    }
    if (this.isCompleted()) {
      return 'Session complete. Great job.';
    }
    if (!this.isRunning()) {
      return 'Set your timings and tap the circle to start.';
    }
    return `${this.currentPhaseLabel()} for ${this.secondsRemaining()}s`;
  });

  readonly circleActionLabel = computed(() => {
    if (this.isRunning()) {
      return 'Stop session';
    }
    if (this.isCompleted()) {
      return 'Start again';
    }
    return 'Start session';
  });

  constructor() {
    if (typeof document === 'undefined') {
      return;
    }

    this.isFullscreen.set(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', this.handleFullscreenChange);
  }

  toggleSession(): void {
    if (this.isRunning()) {
      this.stopSession();
      return;
    }
    this.startSession();
  }

  toggleSettings(): void {
    this.isSettingsOpen.update((open) => !open);
  }

  async toggleFullscreen(): Promise<void> {
    if (typeof document === 'undefined') {
      return;
    }

    const rootElement = document.documentElement;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await rootElement.requestFullscreen();
      }
    } catch {
      this.formError.set('Fullscreen is not available in this browser context.');
    }
  }

  closeSettings(): void {
    this.isSettingsOpen.set(false);
  }

  previousPreset(): void {
    this.cyclePreset(-1);
  }

  nextPreset(): void {
    this.cyclePreset(1);
  }

  applyPreset(preset: '4784' | '4444' | '4040'): void {
    if (this.isRunning()) {
      return;
    }

    this.promptMode.set('standard');

    const presetPatterns: Record<'4784' | '4444' | '4040', [number, number, number, number, number]> = {
      '4784': [4, 7, 8, 4, 30],
      '4444': [4, 4, 4, 4, 50],
      '4040': [4, 0, 4, 0, 111],
    };

    const [inhaleSeconds, holdInSeconds, exhaleSeconds, holdOutSeconds, repetitions] = presetPatterns[preset];

    this.configForm.patchValue({
      repetitions,
      inhaleMinutes: 0,
      inhaleSeconds,
      holdInhaleMinutes: 0,
      holdInhaleSeconds: holdInSeconds,
      exhaleMinutes: 0,
      exhaleSeconds,
      holdExhaleMinutes: 0,
      holdExhaleSeconds: holdOutSeconds,
    });

    const labels: Record<'4784' | '4444' | '4040', string> = {
      '4784': 'Calm (4-7-8-4)',
      '4444': 'Box (4-4-4-4)',
      '4040': 'Anulom Vilom (4-0-4-0)',
    };
    this.selectedPresetKey.set(preset);
    this.selectedPresetLabel.set(labels[preset]);
  }

  applyRecoveryPreset(preset: 'kumbhaka' | 'kapalabhati' | 'tummo'): void {
    if (this.isRunning()) {
      return;
    }

    this.promptMode.set('recovery');

    const presetPatterns: Record<'kumbhaka' | 'kapalabhati' | 'tummo', [number, number, number, number]> = {
      kumbhaka: [45, 30, 60, 5],
      kapalabhati: [90, 30, 60, 5],
      tummo: [90, 30, 90, 5],
    };

    const [startSeconds, holdOutSeconds, holdInSeconds, repetitions] = presetPatterns[preset];
    const start = this.secondsToMinuteSecond(startSeconds);
    const holdOut = this.secondsToMinuteSecond(holdOutSeconds);
    const holdIn = this.secondsToMinuteSecond(holdInSeconds);

    this.configForm.patchValue({
      repetitions,
      inhaleMinutes: start.minutes,
      inhaleSeconds: start.seconds,
      holdInhaleMinutes: holdOut.minutes,
      holdInhaleSeconds: holdOut.seconds,
      exhaleMinutes: 0,
      exhaleSeconds: 0,
      holdExhaleMinutes: holdIn.minutes,
      holdExhaleSeconds: holdIn.seconds,
    });

    const labels: Record<'kumbhaka' | 'kapalabhati' | 'tummo', string> = {
      kumbhaka: 'Kumbhaka (45-30-60)',
      kapalabhati: 'Kapalabhati (90-30-60)',
      tummo: 'Tummo (90-30-90)',
    };
    this.selectedPresetKey.set(preset);
    this.selectedPresetLabel.set(labels[preset]);
  }

  private cyclePreset(direction: -1 | 1): void {
    if (this.isRunning()) {
      return;
    }

    const currentIndex = this.presetOrder.indexOf(this.selectedPresetKey());
    const baseIndex = currentIndex >= 0 ? currentIndex : 0;
    const nextIndex = (baseIndex + direction + this.presetOrder.length) % this.presetOrder.length;
    this.applyPresetByKey(this.presetOrder[nextIndex]);
  }

  private applyPresetByKey(preset: PresetKey): void {
    if (preset === '4784' || preset === '4444' || preset === '4040') {
      this.applyPreset(preset);
      return;
    }

    this.applyRecoveryPreset(preset);
  }

  startSession(): void {
    if (this.configForm.invalid) {
      this.configForm.markAllAsTouched();
      return;
    }

    const config = this.currentConfig();
    if (!config) {
      return;
    }

    this.clearTimer();
    this.formError.set(null);
    this.isInterRepetitionBreak.set(false);
    this.closeSettings();
    this.isRunning.set(true);
    this.isCompleted.set(false);
    this.elapsedSeconds.set(0);
    this.phaseIndex = 0;
    this.startNextPhase(config);
  }

  stopSession(): void {
    this.clearTimer();
    this.cancelSpeech();
    this.isRunning.set(false);
    this.isCompleted.set(false);
    this.isInterRepetitionBreak.set(false);
    this.currentPhase.set(null);
    this.secondsRemaining.set(0);
    this.activePhaseDuration.set(0);
  }

  ngOnDestroy(): void {
    this.clearTimer();
    this.cancelSpeech();
    if (typeof document !== 'undefined') {
      document.removeEventListener('fullscreenchange', this.handleFullscreenChange);
    }
    this.audioContext?.close();
  }

  private startNextPhase(config: BreathingConfig): void {
    if (!this.isRunning()) {
      return;
    }

    const remainingSessionSeconds = config.totalDuration - this.elapsedSeconds();
    if (remainingSessionSeconds <= 0) {
      this.completeSession();
      return;
    }

    const nextPhase = this.getNextActivePhase(config);
    if (!nextPhase) {
      this.formError.set('Please set at least one phase duration above 0 seconds.');
      this.completeSession();
      return;
    }

    this.isInterRepetitionBreak.set(false);
    const phaseDuration = Math.min(nextPhase.duration, remainingSessionSeconds);

    this.currentPhase.set(nextPhase.phase);
    this.activePhaseDuration.set(phaseDuration);
    this.secondsRemaining.set(phaseDuration);
    this.playPhaseCue(nextPhase.phase);

    this.clearTimer();
    this.timerId = setInterval(() => {
      const nextRemaining = this.secondsRemaining() - 1;
      this.secondsRemaining.set(Math.max(0, nextRemaining));
      this.elapsedSeconds.update((seconds) => seconds + 1);

      if (this.elapsedSeconds() >= config.totalDuration) {
        this.completeSession();
        return;
      }

      if (nextRemaining <= 0) {
        if (this.shouldStartInterRepetitionBreak(config)) {
          this.startInterRepetitionBreak(config);
          return;
        }
        this.phaseIndex = (this.phaseIndex + 1) % this.phaseOrder.length;
        this.startNextPhase(config);
      }
    }, 1000);
  }

  private completeSession(): void {
    this.clearTimer();
    this.isRunning.set(false);
    this.isCompleted.set(true);
    this.isInterRepetitionBreak.set(false);
    this.currentPhase.set(null);
    this.secondsRemaining.set(0);
    this.activePhaseDuration.set(0);
    this.playCompletionCue();
  }

  private currentConfig(): BreathingConfig | null {
    const repetitions = this.configForm.controls.repetitions.value;
    const phases = this.phaseDurationsFromForm();

    const hasAnyPhaseDuration = Object.values(phases).some((duration) => duration > 0);
    if (!hasAnyPhaseDuration) {
      this.formError.set('At least one breathing phase must be above 0 seconds.');
      return null;
    }

    const cycleDuration = phases.inhale + phases.holdInhale + phases.exhale + phases.holdExhale;
    if (cycleDuration <= 0) {
      this.formError.set('A single breathing cycle must be at least 1 second.');
      return null;
    }

    const breakDuration =
      this.promptMode() === 'recovery' && repetitions > 1 ? (repetitions - 1) * this.interRepetitionBreakSeconds : 0;

    const totalDuration = repetitions * cycleDuration + breakDuration;

    return {
      repetitions,
      totalDuration,
      phases,
    };
  }

  private phaseDurationsFromForm(): Record<BreathingPhase, number> {
    return this.phaseDurationsFromValues(this.configForm.getRawValue());
  }

  private phaseDurationsFromValues(
    values: Partial<ReturnType<App['configForm']['getRawValue']>>,
  ): Record<BreathingPhase, number> {
    return {
      inhale: this.toSeconds(values.inhaleMinutes ?? 0, values.inhaleSeconds ?? 0),
      holdInhale: this.toSeconds(values.holdInhaleMinutes ?? 0, values.holdInhaleSeconds ?? 0),
      exhale: this.toSeconds(values.exhaleMinutes ?? 0, values.exhaleSeconds ?? 0),
      holdExhale: this.toSeconds(values.holdExhaleMinutes ?? 0, values.holdExhaleSeconds ?? 0),
    };
  }

  private getNextActivePhase(config: BreathingConfig): { phase: BreathingPhase; duration: number } | null {
    for (let attempt = 0; attempt < this.phaseOrder.length; attempt += 1) {
      const phase = this.phaseOrder[this.phaseIndex];
      const duration = config.phases[phase];
      if (duration > 0) {
        return { phase, duration };
      }
      this.phaseIndex = (this.phaseIndex + 1) % this.phaseOrder.length;
    }
    return null;
  }

  private toSeconds(minutes: number, seconds: number): number {
    return minutes * 60 + seconds;
  }

  private clearTimer(): void {
    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
  }

  private shouldStartInterRepetitionBreak(config: BreathingConfig): boolean {
    const isRecoveryPattern = this.promptMode() === 'recovery';
    const isCycleEnd = this.phaseIndex === this.phaseOrder.length - 1;
    const hasRemainingSessionTime = this.elapsedSeconds() < config.totalDuration;
    return isRecoveryPattern && isCycleEnd && hasRemainingSessionTime;
  }

  private startInterRepetitionBreak(config: BreathingConfig): void {
    this.clearTimer();
    this.isInterRepetitionBreak.set(true);
    this.currentPhase.set(null);
    this.activePhaseDuration.set(this.interRepetitionBreakSeconds);
    this.secondsRemaining.set(this.interRepetitionBreakSeconds);

    if (this.configForm.controls.voicePrompts.value) {
      this.speak('Break');
    }

    this.timerId = setInterval(() => {
      const nextRemaining = this.secondsRemaining() - 1;
      this.secondsRemaining.set(Math.max(0, nextRemaining));
      this.elapsedSeconds.update((seconds) => seconds + 1);

      if (this.elapsedSeconds() >= config.totalDuration) {
        this.completeSession();
        return;
      }

      if (nextRemaining <= 0) {
        this.isInterRepetitionBreak.set(false);
        this.phaseIndex = 0;
        this.startNextPhase(config);
      }
    }, 1000);
  }

  private playPhaseCue(phase: BreathingPhase): void {
    const frequencies: Record<BreathingPhase, number> = {
      inhale: 440,
      holdInhale: 523,
      exhale: 392,
      holdExhale: 523,
    };
    this.playTone(frequencies[phase], 0.16);

    if (this.configForm.controls.voicePrompts.value) {
      this.speak(this.phaseLabelFor(phase));
    }
  }

  private phaseLabelFor(phase: BreathingPhase): string {
    return this.promptMode() === 'recovery' ? this.recoveryPhaseLabels[phase] : this.standardPhaseLabels[phase];
  }

  private secondsToMinuteSecond(totalSeconds: number): { minutes: number; seconds: number } {
    return {
      minutes: Math.floor(totalSeconds / 60),
      seconds: totalSeconds % 60,
    };
  }

  private playCompletionCue(): void {
    this.playTone(659, 0.2);
    window.setTimeout(() => this.playTone(784, 0.24), 220);
    if (this.configForm.controls.voicePrompts.value) {
      this.speak('Session complete');
    }
  }

  private playTone(frequency: number, durationSeconds: number): void {
    if (typeof window === 'undefined') {
      return;
    }

    const context = this.getAudioContext();
    if (!context) {
      return;
    }

    const oscillator = context.createOscillator();
    const gainNode = context.createGain();

    oscillator.type = 'sine';
    oscillator.frequency.value = frequency;

    const now = context.currentTime;
    gainNode.gain.setValueAtTime(0.0001, now);
    gainNode.gain.exponentialRampToValueAtTime(0.08, now + 0.02);
    gainNode.gain.exponentialRampToValueAtTime(0.0001, now + durationSeconds);

    oscillator.connect(gainNode);
    gainNode.connect(context.destination);

    oscillator.start(now);
    oscillator.stop(now + durationSeconds);
  }

  private getAudioContext(): AudioContext | null {
    if (typeof window === 'undefined') {
      return null;
    }

    if (!this.audioContext) {
      const AudioContextCtor = window.AudioContext;
      if (!AudioContextCtor) {
        return null;
      }
      this.audioContext = new AudioContextCtor();
    }

    if (this.audioContext.state === 'suspended') {
      void this.audioContext.resume();
    }

    return this.audioContext;
  }

  private speak(text: string): void {
    if (typeof window === 'undefined' || !window.speechSynthesis) {
      return;
    }

    const utterance = new SpeechSynthesisUtterance(text);
    utterance.rate = 0.92;
    utterance.pitch = 1;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
  }

  private cancelSpeech(): void {
    if (typeof window === 'undefined' || !window.speechSynthesis) {
      return;
    }
    window.speechSynthesis.cancel();
  }
}
