import type { DailyQuestion } from "../../content/schemas";
import { publishedOnly } from "../gate";
import rawFile from "./dailyQuestions.json";

// "Pregunta del día" — one light question a day on Hoy, and how other mamás
// answered it (components/home/DailyQuestionCard.tsx, lib/poll/dailyPoll.ts).
//
// Validated at BUILD time only (plan 1.9): `npm run validate:content`, which
// `prebuild` runs, and lib/seed/seedContent.test.ts. The root layout loads
// this file, so validating it at import put the content schemas in every
// screen's JavaScript. Passed through `publishedOnly()` as before. It lives in
// lib/seed/py/ because the questions are cultural (the madrina, polcas and
// guaranias, Guaraní at home).
//
// The list is also the server's whitelist: `/api/v1/poll` counts an answer
// only for a question id and option key published here, so the anonymous
// counter cannot be used as a free-form store. Removing a question stops new
// answers to it; its old counts stay in `contentStats` and are never read.

const file = rawFile as { lang: string; items: DailyQuestion[] };

export const DAILY_QUESTIONS_LANG = file.lang;

export const PUBLISHED_DAILY_QUESTIONS: DailyQuestion[] = publishedOnly(file.items);
