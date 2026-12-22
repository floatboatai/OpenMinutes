export interface AsrStartInput {
    sampleRate: 16000;
    format: 'pcm';
    semanticPunctuationEnabled?: boolean;
    speakerDiarizationEnabled?: boolean;
    hotwords?: string[];
}
export interface AsrSpeakerIdentity {
    bindingId: string;
    displayName: string;
    source: 'default' | 'manual' | 'voiceprint' | 'context';
}
export interface AsrUtterance {
    speaker?: AsrSpeakerIdentity;
    speakerOrigin?: AsrSpeakerOrigin;
    text: string;
    definite?: boolean;
    speakerId?: string | number;
    startTimeMs?: number;
    endTimeMs?: number;
}
export interface AsrRecovery {
    state: 'recovering' | 'ready';
    attempt: number;
    /** null 表示音频已在本机保存，网络恢复前持续退避。 */
    maxAttempts: number | null;
    bufferedAudioMs: number;
    confirmedAudioMs: number;
    retryAfterMs?: number;
}
export interface AsrSpeakerOrigin {
    streamId: string;
    bindingId: string;
    startTimeMs: number;
    endTimeMs: number;
}
export interface AsrSpeakerAssignment extends AsrSpeakerOrigin {
    speaker: AsrSpeakerIdentity;
}
export interface AsrSession {
    streamId: string;
    status: 'running' | 'stopping' | 'completed' | 'failed' | 'cancelled';
    text: string;
    errorCode: string | null;
    nextSequence: number;
    utterances?: AsrUtterance[];
    recovery?: AsrRecovery;
}
export interface AsrProgress {
    type: 'started' | 'partial' | 'final' | 'stopped' | 'error' | 'recovering' | 'recovered' | 'speakers';
    recovery?: AsrRecovery;
    speaker?: AsrSpeakerIdentity;
    speakers?: Array<{
        speakerId: string;
        speaker: AsrSpeakerIdentity;
    }>;
    speakerAssignments?: AsrSpeakerAssignment[];
    text?: string;
    speakerId?: string | number;
    utterances?: AsrUtterance[];
    isSentenceEnd?: boolean;
    errorCode?: string;
    recoverable?: boolean;
}
export type AsrEvent = {
    type: 'event';
    cursor: number;
    event: AsrProgress;
} | {
    type: 'result';
    cursor: number;
    session: AsrSession;
} | {
    type: 'done';
    requestId: string;
};
