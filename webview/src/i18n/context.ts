// The translator for what is drawn deep in the conversation (a code block in a message), where it is not handed down.
import { createContext } from 'react';
import { createTranslator, type Translator } from '.';

export const TranslatorContext = createContext<Translator>(createTranslator('en'));
