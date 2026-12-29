import type { FsrsService, CardScheduleState } from '../fsrs/fsrs.service';
import type { AiService } from '../ai/ai.service';
export async function relatedExample(
  targetCard: { front: string },
  cards: Array<CardScheduleState & { front: string }>,
  fsrsService: FsrsService,
  aiService: AiService,
) {
  const proficiencyRank = {
    PROFICIENT: 0,
    FAIR: 1,
    UNSTABLE: 2,
    NEEDS_WORK: 3,
  } as const;
  const familiarWords = cards
    .map((card) => {
      const proficiency = fsrsService.calculateProficiency({
        state: card.state,
        due: card.due,
        stability: card.stability,
        difficulty: card.difficulty,
        elapsedDays: card.elapsedDays,
        scheduledDays: card.scheduledDays,
        reps: card.reps,
        lapses: card.lapses,
        lastReview: card.lastReview,
        learningStep: card.learningStep,
      });
      return { word: card.front.trim(), proficiency };
    })
    .filter((item) => item.word && item.proficiency)
    .sort(
      (a, b) =>
        proficiencyRank[a.proficiency!] - proficiencyRank[b.proficiency!],
    )
    .map((item) => item.word)
    .filter((word, index, words) => words.indexOf(word) === index)
    .slice(0, 30);

  const generated = await aiService.generateRelatedExample(
    targetCard.front,
    familiarWords,
  );

  const knownWords = new Set(
    [targetCard.front, ...cards.map((card) => card.front)].map((word) =>
      normalizeWord(word),
    ),
  );
  const sentenceWords = new Set(
    generated.enExample
      .match(/[A-Za-z]+(?:[-'][A-Za-z]+)*/g)
      ?.map((word) => normalizeWord(word)) ?? [],
  );
  const unfamiliarWords = generated.unfamiliarWords.filter((word) => {
    const normalizedWord = normalizeWord(word);
    return sentenceWords.has(normalizedWord) && !knownWords.has(normalizedWord);
  });
  const unfamiliarWordSet = new Set(
    unfamiliarWords.map((word) => normalizeWord(word)),
  );
  const learningWords = [targetCard.front]
    .map((word) => normalizeWord(word))
    .filter(
      (word, index, words) =>
        sentenceWords.has(word) &&
        !unfamiliarWordSet.has(word) &&
        words.indexOf(word) === index,
    );
  return {
    ...generated,
    unfamiliarWords,
    learningWords,
  };
}

function normalizeWord(word: string): string {
  return word
    .toLocaleLowerCase('en-US')
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9-]/g, '');
}
