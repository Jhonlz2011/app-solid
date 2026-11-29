import { Component, For, Show } from 'solid-js';
import { cn } from '@shared/lib/utils';

export interface AuthStepperProps {
    steps: string[];
    current: number;
    onStepClick?: (stepIndex: number) => void;
    class?: string;
}

export const AuthStepper: Component<AuthStepperProps> = (props) => {
    return (
        <nav
            aria-label="Progreso de registro"
            class={cn('flex items-center justify-between gap-1.5 sm:gap-2 mb-6 w-full max-w-full px-0.5 select-none', props.class)}
        >
            <For each={props.steps}>{(label, i) => {
                const isCompleted = () => i() < props.current;
                const isCurrent = () => i() === props.current;
                const isLast = () => i() === props.steps.length - 1;
                const canClick = () => Boolean(props.onStepClick && isCompleted());

                return (
                    <>
                        <button
                            type="button"
                            disabled={!canClick()}
                            aria-current={isCurrent() ? 'step' : undefined}
                            onClick={() => {
                                if (canClick()) props.onStepClick?.(i());
                            }}
                            class={cn(
                                'flex items-center gap-1.5 sm:gap-2 rounded-full shrink-0 transition-opacity',
                                canClick() ? 'cursor-pointer hover:opacity-85 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40' : 'cursor-default',
                            )}
                        >
                            {/* Step Circle Indicator */}
                            <div
                                class={cn(
                                    'size-7 rounded-full flex items-center justify-center text-xs font-bold transition-all duration-300 shrink-0',
                                    isCompleted() && 'bg-primary text-on-primary shadow-xs shadow-primary/20',
                                    isCurrent() && 'bg-primary/15 text-primary ring-2 ring-primary ring-offset-1 ring-offset-card font-extrabold',
                                    !isCompleted() && !isCurrent() && 'bg-card-alt text-muted border border-border',
                                )}
                            >
                                <Show when={isCompleted()} fallback={<span>{i() + 1}</span>}>
                                    <svg class="size-3.5" viewBox="0 0 20 20" fill="currentColor">
                                        <path
                                            fill-rule="evenodd"
                                            d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z"
                                            clip-rule="evenodd"
                                        />
                                    </svg>
                                </Show>
                            </div>

                            {/* Step Label */}
                            <span
                                class={cn(
                                    'text-xs tracking-tight whitespace-nowrap hidden sm:inline transition-colors duration-200',
                                    isCurrent() ? 'text-heading font-semibold' : isCompleted() ? 'text-text font-medium' : 'text-muted font-medium',
                                )}
                            >
                                {label}
                            </span>
                        </button>

                        {/* Fluid connector line between steps (never overflows card boundaries) */}
                        <Show when={!isLast()}>
                            <div
                                class={cn(
                                    'flex-1 min-w-2 h-0.5 transition-colors duration-300 rounded-full',
                                    isCompleted() ? 'bg-primary' : 'bg-border',
                                )}
                            />
                        </Show>
                    </>
                );
            }}</For>
        </nav>
    );
};

export default AuthStepper;
