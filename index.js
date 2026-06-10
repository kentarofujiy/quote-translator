// @ts-nocheck
import { eventSource, event_types, saveSettingsDebounced } from '../../../../script.js';
import { extension_settings, getContext, renderExtensionTemplateAsync } from '../../../extensions.js';
import { SECRET_KEYS, secret_state } from '../../../secrets.js';

const TEMPLATE_MODULE = 'third-party/quote-translator';
const SETTINGS_KEY = 'quoteTranslator';
const SETTINGS_VERSION = 1;

const DEFAULT_PROMPT_TEMPLATE = [
    'Translate the following text to {TARGET_LANGUAGE}.',
    'Use an informal, colloquial register that sounds like a native speaker in everyday casual conversation.',
    'Include natural slang, idiomatic expressions, and informal grammatical patterns typical of everyday speech.',
    'Do not sanitize, formalize, or add any explanations.',
    'Return only the translation, nothing else.',
    '',
    'Text:',
    '{TEXT}',
    '',
    'Translation:',
].join('\n');

const DEFAULT_SETTINGS = {
    settingsVersion: SETTINGS_VERSION,
    enabled: true,
    backend: 'nanogpt',
    nanogptModel: 'zai-org/glm-5.1',
    ollamaEndpoint: 'http://localhost:11434',
    ollamaModel: 'llama3',
    targetLanguage: 'Portuguese (Brazil)',
    temperature: 0.6,
    maxTokens: 2000,
    promptTemplate: DEFAULT_PROMPT_TEMPLATE,
};

const runtimeState = {
    initialized: false,
    running: false,
};

function clampNumber(value, min, max, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
        return fallback;
    }

    return Math.min(max, Math.max(min, number));
}

function getSettings() {
    if (!extension_settings[SETTINGS_KEY] || typeof extension_settings[SETTINGS_KEY] !== 'object') {
        extension_settings[SETTINGS_KEY] = structuredClone(DEFAULT_SETTINGS);
    }

    const settings = extension_settings[SETTINGS_KEY];

    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
        if (settings[key] === undefined) {
            settings[key] = value;
        }
    }

    settings.settingsVersion = SETTINGS_VERSION;
    settings.enabled = Boolean(settings.enabled);
    settings.backend = ['nanogpt', 'ollama'].includes(settings.backend) ? settings.backend : 'nanogpt';
    settings.nanogptModel = String(settings.nanogptModel ?? '').trim() || DEFAULT_SETTINGS.nanogptModel;
    settings.ollamaEndpoint = String(settings.ollamaEndpoint ?? '').trim() || DEFAULT_SETTINGS.ollamaEndpoint;
    settings.ollamaModel = String(settings.ollamaModel ?? '').trim() || DEFAULT_SETTINGS.ollamaModel;
    settings.targetLanguage = String(settings.targetLanguage ?? '').trim() || DEFAULT_SETTINGS.targetLanguage;
    settings.temperature = clampNumber(settings.temperature, 0, 2, DEFAULT_SETTINGS.temperature);
    settings.maxTokens = clampNumber(settings.maxTokens, 16, 4000, DEFAULT_SETTINGS.maxTokens);
    settings.promptTemplate = String(settings.promptTemplate ?? '').trim() || DEFAULT_SETTINGS.promptTemplate;

    return settings;
}

function showToast(level, message) {
    if (globalThis.toastr?.[level]) {
        globalThis.toastr[level](message, 'Quote Translator');
    }
}

function setStatus(text) {
    const element = document.getElementById('quote_translator_status');
    if (element) {
        element.textContent = text;
    }
}

function buildPrompt(text, targetLanguage, template) {
    return template
        .split('{TARGET_LANGUAGE}').join(targetLanguage)
        .split('{TEXT}').join(text);
}

async function callNanoGPT(promptText, settings) {
    if (!secret_state[SECRET_KEYS.NANOGPT]) {
        throw new Error('Set your NanoGPT API key in API Connections first.');
    }

    const context = getContext();
    const response = await fetch('/api/backends/chat-completions/generate', {
        method: 'POST',
        headers: context.getRequestHeaders(),
        body: JSON.stringify({
            chat_completion_source: 'nanogpt',
            model: settings.nanogptModel,
            messages: [
                { role: 'system', content: 'You are a professional translator. Return only the translation, nothing else.' },
                { role: 'user', content: promptText },
            ],
            temperature: settings.temperature,
            max_tokens: settings.maxTokens,
            stream: false,
            include_reasoning: false,
            reasoning_effort: 'none',
        }),
    });

    const rawText = await response.text();
    let data = null;

    try {
        data = rawText ? JSON.parse(rawText) : null;
    } catch {
        data = null;
    }

    if (!response.ok) {
        const message = String(data?.error?.message ?? data?.error ?? rawText ?? 'NanoGPT request failed.').trim();
        throw new Error(message || 'NanoGPT request failed.');
    }

    const content = String(data?.choices?.[0]?.message?.content ?? '').trim();
    if (!content) {
        throw new Error('Translation returned empty output. The model may have used all tokens for reasoning. Try increasing max tokens or switching to a non-reasoning model (e.g. gpt-4o-mini).');
    }

    return content;
}

async function callOllama(promptText, settings) {
    let response;

    try {
        response = await fetch(`${settings.ollamaEndpoint}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: settings.ollamaModel,
                messages: [
                    { role: 'system', content: 'You are a professional translator. Return only the translation, nothing else.' },
                    { role: 'user', content: promptText },
                ],
                stream: false,
                options: {
                    temperature: settings.temperature,
                    num_predict: settings.maxTokens,
                },
            }),
        });
    } catch (error) {
        throw new Error('Ollama request failed. Ensure Ollama is running and CORS is configured for the SillyTavern origin.');
    }

    const rawText = await response.text();
    let data = null;

    try {
        data = rawText ? JSON.parse(rawText) : null;
    } catch {
        data = null;
    }

    if (!response.ok) {
        const message = String(data?.error ?? rawText ?? 'Ollama request failed.').trim();
        throw new Error(message || 'Ollama request failed.');
    }

    return String(data?.message?.content ?? '').trim();
}

async function translateSegment(text, settings) {
    const prompt = buildPrompt(text, settings.targetLanguage, settings.promptTemplate);

    if (settings.backend === 'ollama') {
        return callOllama(prompt, settings);
    }

    return callNanoGPT(prompt, settings);
}

async function handleTranslateClick() {
    if (runtimeState.running) {
        return;
    }

    const settings = getSettings();

    if (!settings.enabled) {
        return;
    }

    const textarea = document.querySelector('#send_textarea');
    if (!(textarea instanceof HTMLTextAreaElement)) {
        return;
    }

    if (!textarea.value.trim()) {
        showToast('warning', 'No text to translate.');
        return;
    }

    const text = textarea.value;
    const matches = [...text.matchAll(/"([^"]*)"/g)];

    if (matches.length === 0) {
        showToast('info', 'No double-quoted segments found.');
        return;
    }

    runtimeState.running = true;
    setStatus('Translating...');

    try {
        const translations = [];

        for (const match of matches) {
            const inner = match[1];
            if (!inner.trim()) {
                translations.push(null);
                continue;
            }

            translations.push(await translateSegment(inner, settings));
        }

        let matchIndex = 0;
        const result = text.replace(/"([^"]*)"/g, (fullMatch, inner) => {
            const translated = translations[matchIndex++];
            if (!translated || !inner.trim()) {
                return fullMatch;
            }

            return `"${translated}" ("${inner}")`;
        });

        textarea.value = result;
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
        textarea.focus();

        const count = translations.filter(Boolean).length;
        setStatus('Done');
        showToast('success', `Translated ${count} segment${count !== 1 ? 's' : ''}.`);
    } catch (error) {
        console.error('[Quote Translator] Translation failed', error);
        setStatus('Failed');
        showToast('error', error instanceof Error ? error.message : 'Translation failed.');
    } finally {
        runtimeState.running = false;
    }
}

function updateButtonVisibility(enabled) {
    const btn = document.getElementById('quote_translator_btn');
    if (btn) {
        btn.classList.toggle('quote-translator-hidden', !enabled);
    }
}

function insertTranslateButton() {
    const sendForm = document.getElementById('rightSendForm');
    const sendBut = document.getElementById('send_but');

    if (!sendForm || document.getElementById('quote_translator_btn')) {
        return;
    }

    const btn = document.createElement('div');
    btn.id = 'quote_translator_btn';
    btn.className = 'fa-solid fa-language interactable';
    btn.title = 'Translate quoted segments';

    if (!getSettings().enabled) {
        btn.classList.add('quote-translator-hidden');
    }

    btn.addEventListener('click', () => void handleTranslateClick());
    sendForm.insertBefore(btn, sendBut);
}

function updateBackendFieldVisibility(backend) {
    const nanogptFields = document.getElementById('quote_translator_nanogpt_fields');
    const ollamaFields = document.getElementById('quote_translator_ollama_fields');

    if (nanogptFields) {
        nanogptFields.classList.toggle('quote-translator-hidden', backend !== 'nanogpt');
    }

    if (ollamaFields) {
        ollamaFields.classList.toggle('quote-translator-hidden', backend !== 'ollama');
    }
}

function bindSettings() {
    const settings = getSettings();

    const enabled = document.getElementById('quote_translator_enabled');
    const backend = document.getElementById('quote_translator_backend');
    const nanogptModel = document.getElementById('quote_translator_nanogpt_model');
    const ollamaEndpoint = document.getElementById('quote_translator_ollama_endpoint');
    const ollamaModel = document.getElementById('quote_translator_ollama_model');
    const targetLanguage = document.getElementById('quote_translator_target_language');
    const temperature = document.getElementById('quote_translator_temperature');
    const temperatureValue = document.getElementById('quote_translator_temperature_value');
    const maxTokens = document.getElementById('quote_translator_max_tokens');
    const maxTokensValue = document.getElementById('quote_translator_max_tokens_value');
    const promptTemplate = document.getElementById('quote_translator_prompt_template');

    if (enabled instanceof HTMLInputElement) {
        enabled.checked = settings.enabled;
        enabled.addEventListener('input', () => {
            settings.enabled = enabled.checked;
            saveSettingsDebounced();
            updateButtonVisibility(settings.enabled);
        });
    }

    if (backend instanceof HTMLSelectElement) {
        backend.value = settings.backend;
        updateBackendFieldVisibility(settings.backend);
        backend.addEventListener('input', () => {
            settings.backend = backend.value;
            saveSettingsDebounced();
            updateBackendFieldVisibility(settings.backend);
        });
    }

    if (nanogptModel instanceof HTMLInputElement) {
        nanogptModel.value = settings.nanogptModel;
        nanogptModel.addEventListener('input', () => {
            settings.nanogptModel = nanogptModel.value.trim() || DEFAULT_SETTINGS.nanogptModel;
            saveSettingsDebounced();
        });
    }

    if (ollamaEndpoint instanceof HTMLInputElement) {
        ollamaEndpoint.value = settings.ollamaEndpoint;
        ollamaEndpoint.addEventListener('input', () => {
            settings.ollamaEndpoint = ollamaEndpoint.value.trim() || DEFAULT_SETTINGS.ollamaEndpoint;
            saveSettingsDebounced();
        });
    }

    if (ollamaModel instanceof HTMLInputElement) {
        ollamaModel.value = settings.ollamaModel;
        ollamaModel.addEventListener('input', () => {
            settings.ollamaModel = ollamaModel.value.trim() || DEFAULT_SETTINGS.ollamaModel;
            saveSettingsDebounced();
        });
    }

    if (targetLanguage instanceof HTMLInputElement) {
        targetLanguage.value = settings.targetLanguage;
        targetLanguage.addEventListener('input', () => {
            settings.targetLanguage = targetLanguage.value.trim() || DEFAULT_SETTINGS.targetLanguage;
            saveSettingsDebounced();
        });
    }

    if (temperature instanceof HTMLInputElement && temperatureValue instanceof HTMLElement) {
        temperature.value = String(settings.temperature);
        temperatureValue.textContent = String(settings.temperature);
        temperature.addEventListener('input', () => {
            settings.temperature = clampNumber(temperature.value, 0, 2, DEFAULT_SETTINGS.temperature);
            temperatureValue.textContent = String(settings.temperature);
            saveSettingsDebounced();
        });
    }

    if (maxTokens instanceof HTMLInputElement && maxTokensValue instanceof HTMLElement) {
        maxTokens.value = String(settings.maxTokens);
        maxTokensValue.textContent = `${settings.maxTokens} tokens`;
        maxTokens.addEventListener('input', () => {
            settings.maxTokens = clampNumber(maxTokens.value, 16, 2000, DEFAULT_SETTINGS.maxTokens);
            maxTokensValue.textContent = `${settings.maxTokens} tokens`;
            saveSettingsDebounced();
        });
    }

    if (promptTemplate instanceof HTMLTextAreaElement) {
        promptTemplate.value = settings.promptTemplate;
        promptTemplate.addEventListener('input', () => {
            settings.promptTemplate = promptTemplate.value.trim() || DEFAULT_SETTINGS.promptTemplate;
            saveSettingsDebounced();
        });
    }
}

async function renderSettings() {
    if (!document.getElementById('quote_translator_container')) {
        const html = await renderExtensionTemplateAsync(TEMPLATE_MODULE, 'settings');
        const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');

        if (!container) {
            return;
        }

        container.insertAdjacentHTML('beforeend', html);
        bindSettings();
    }

    setStatus('Idle');
}

async function initialize() {
    if (runtimeState.initialized) {
        await renderSettings();
        return;
    }

    runtimeState.initialized = true;
    getSettings();
    await renderSettings();
    insertTranslateButton();
}

eventSource.on(event_types.APP_READY, () => void initialize());
eventSource.on(event_types.EXTENSION_SETTINGS_LOADED, () => void renderSettings());
void initialize();
