import { FeedbackValidationError, FEEDBACK_NOTE_MAX_LENGTH, normalizeFeedbackNote } from './feedback-store';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('normalizeFeedbackNote', () => {
    it('keeps a normal note', () => {
        assert.equal(normalizeFeedbackNote('  很好用  '), '很好用');
    });

    it('treats blank input as absent', () => {
        assert.equal(normalizeFeedbackNote('   '), undefined);
        assert.equal(normalizeFeedbackNote(null), undefined);
    });

    it('rejects an overlong note instead of silently cutting it', () => {
        // 静默截断会让人以为整段都存下了，事后回看才发现少了半句。
        const tooLong = 'a'.repeat(FEEDBACK_NOTE_MAX_LENGTH + 1);
        assert.throws(() => normalizeFeedbackNote(tooLong), FeedbackValidationError);
    });

    it('accepts a note exactly at the limit', () => {
        const atLimit = 'a'.repeat(FEEDBACK_NOTE_MAX_LENGTH);
        assert.equal(normalizeFeedbackNote(atLimit)?.length, FEEDBACK_NOTE_MAX_LENGTH);
    });
});
