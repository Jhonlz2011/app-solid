import { Component, Show, createEffect, createSignal, on, onCleanup } from 'solid-js';
import { SearchIcon } from '@icons/SearchIcon';
import { CloseIcon } from '@icons/CloseIcon';

interface SearchInputProps {
    value: string;
    onSearch: (value: string) => void;
    placeholder?: string;
    debounceMs?: number;
    class?: string;
}

export const SearchInput: Component<SearchInputProps> = (props) => {
    const [localValue, setLocalValue] = createSignal(props.value ?? '');
    let timeout: number | undefined;
    let lastEmitted = props.value ?? '';
    let inputRef: HTMLInputElement | undefined;

    // Sync local input only on genuine external changes (e.g. "Limpiar búsqueda"),
    // never clobbering active typing when our own debounced value echoes back.
    createEffect(on(
        () => props.value ?? '',
        (external) => {
            if (external === lastEmitted) return;
            clearTimeout(timeout);
            lastEmitted = external;
            setLocalValue(external);
        },
        { defer: true },
    ));

    const handleInput = (value: string) => {
        setLocalValue(value);
        clearTimeout(timeout);
        timeout = window.setTimeout(() => {
            lastEmitted = value;
            props.onSearch(value);
        }, props.debounceMs ?? 300);
    };

    const handleClear = () => {
        clearTimeout(timeout);
        lastEmitted = '';
        setLocalValue('');
        props.onSearch('');
        inputRef?.focus();
    };

    onCleanup(() => clearTimeout(timeout));

    return (
        <div class={`group relative ${props.class ?? ''}`}>
            <div class="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <SearchIcon class="size-4.5 text-muted group-hover:text-text/80 group-focus-within:text-text/80 transition-colors" />
            </div>
            <input
                ref={inputRef}
                type="text"
                placeholder={props.placeholder ?? 'Buscar...'}
                value={localValue()}
                onInput={(e) => handleInput(e.currentTarget.value)}
                class={`bg-card border border-border text-text rounded-xl py-1.5 pl-10 w-full placeholder:text-muted outline-none hover:border-border-strong focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:ring-offset-1 focus-visible:ring-offset-bg transition-colors ${localValue() ? 'pr-9' : 'pr-4'}`}
            />
            <Show when={localValue().length > 0}>
                <button
                    type="button"
                    onClick={handleClear}
                    aria-label="Limpiar búsqueda"
                    class="absolute inset-y-0 right-1.5 my-auto size-6 rounded-md flex items-center justify-center text-muted hover:text-text hover:bg-surface transition-colors cursor-pointer"
                >
                    <CloseIcon class="size-3.5" />
                </button>
            </Show>
        </div>
    );
};

export default SearchInput;