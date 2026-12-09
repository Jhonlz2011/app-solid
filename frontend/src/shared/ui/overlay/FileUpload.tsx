/**
 * FileUpload — Native file upload with drag-and-drop.
 * Replaces Ark UI FileUpload to avoid state conflicts with TanStack Form.
 * Styled to match the design system.
 * Updated: Integrated with Ark UI Image Cropper for advanced cropping before uploading.
 */
import { Component, For, Show, splitProps, JSX, createSignal, onCleanup, lazy, Suspense } from 'solid-js';
import { cn } from '../../lib/utils';
import type { CropCoordinates } from '@app/schema/dto';
import { CloseIcon } from '@icons/CloseIcon';

const ImageCropperDialog = lazy(() => import('./ImageCropperDialog'));

// ============================================================================
// TYPES
// ============================================================================
export interface FileUploadProps {
    /** MIME types to accept (e.g., ['image/jpeg', 'image/png']) */
    accept?: string[];
    /** Max number of files */
    maxFiles?: number;
    /** Max file size in bytes */
    maxFileSize?: number;
    /** Callback when NEW files are added. If serverSideCrop=true, files[0] is the original file + cropData has coordinates. Otherwise files[0] is the already-cropped blob. */
    onFilesChange?: (files: File[], cropData?: CropCoordinates) => void;
    /** Whether upload is disabled */
    disabled?: boolean;
    /** Extra class */
    class?: string;
    /** Custom label */
    label?: string;
    /** Existing image URLs to display */
    existingUrls?: string[];
    /** Callback to remove an existing URL */
    onRemoveUrl?: (url: string) => void;
    /** Show image previews */
    showPreview?: boolean;
    /** Child content for the dropzone */
    children?: JSX.Element;
    /** Enable image cropping before file is added */
    crop?: boolean;
    /** Crop area shape ('rectangle' | 'circle') */
    cropShape?: 'rectangle' | 'circle';
    /** Lock aspect ratio for crop area (e.g., 1 for 1:1, 1.77 for 16:9) */
    cropAspectRatio?: number;
    /** Prevent user from changing the aspect ratio in the cropper modal */
    lockAspectRatio?: boolean;
    /** When true, sends the ORIGINAL file + crop coordinates for server-side cropping.
     *  When false (default), sends the already-cropped blob (client-side crop). */
    serverSideCrop?: boolean;
}

// ============================================================================
// MAIN COMPONENT
// ============================================================================
export const FileUploadDropzone: Component<FileUploadProps> = (rawProps) => {
    const [props, _rest] = splitProps(rawProps, [
        'accept', 'maxFiles', 'maxFileSize', 'onFilesChange',
        'disabled', 'class', 'label', 'existingUrls', 'onRemoveUrl', 'showPreview', 'children',
        'crop', 'cropShape', 'cropAspectRatio', 'lockAspectRatio', 'serverSideCrop',
    ]);

    const [isDragging, setIsDragging] = createSignal(false);
    const [pendingPreviews, setPendingPreviews] = createSignal<Array<{ file: File; url: string }>>([]);
    
    // Cropper State
    const [cropImageSrc, setCropImageSrc] = createSignal<string | null>(null);
    const [originalCropFile, setOriginalCropFile] = createSignal<File | null>(null);
    const [cropFileName, setCropFileName] = createSignal<string>('image.webp');
    const [cropFileType, setCropFileType] = createSignal<string>('image/webp');
    const [isCropping, setIsCropping] = createSignal(false);
    const [isOwnCropUrl, setIsOwnCropUrl] = createSignal(false);

    let fileInputRef!: HTMLInputElement;
    let dragCounter = 0;

    const maxFiles = () => props.maxFiles ?? 5;
    const maxFileSize = () => props.maxFileSize ?? 5 * 1024 * 1024;
    const acceptStr = () => props.accept?.join(',') ?? 'image/*';

    // Cleanup object URLs on unmount
    onCleanup(() => {
        pendingPreviews().forEach(p => URL.revokeObjectURL(p.url));
        if (cropImageSrc() && isOwnCropUrl()) {
            URL.revokeObjectURL(cropImageSrc()!);
        }
    });

    const validateAndAddFiles = (files: FileList | File[]) => {
        const fileArray = Array.from(files);

        // If crop is enabled, handle single image crop flow
        if (props.crop && fileArray.length > 0 && fileArray[0].type.startsWith('image/')) {
            const file = fileArray[0];
            // Validate size before cropping
            if (file.size > maxFileSize()) {
                console.warn('File too large');
                return;
            }
            
            // Clean up previous crop image source if it exists
            if (cropImageSrc() && isOwnCropUrl()) {
                URL.revokeObjectURL(cropImageSrc()!);
            }

            const webpName = file.name.replace(/\.[^/.]+$/, "") + ".webp";
            setCropFileName(webpName);
            setCropFileType('image/webp');
            setOriginalCropFile(file);
            setCropImageSrc(URL.createObjectURL(file));
            setIsOwnCropUrl(true);
            setIsCropping(true);
            return;
        }

        const currentCount = pendingPreviews().length + (props.existingUrls?.length ?? 0);
        const remaining = maxFiles() - currentCount;

        if (remaining <= 0) return;

        const accepted: File[] = [];
        for (const file of fileArray.slice(0, remaining)) {
            // Check size
            if (file.size > maxFileSize()) continue;
            // Check MIME
            if (props.accept && props.accept.length > 0) {
                const matches = props.accept.some(mime => {
                    if (mime.endsWith('/*')) {
                        return file.type.startsWith(mime.replace('/*', '/'));
                    }
                    return file.type === mime;
                });
                if (!matches) continue;
            }
            accepted.push(file);
        }

        if (accepted.length > 0) {
            // Create preview URLs
            const newPreviews = accepted.map(file => ({
                file,
                url: URL.createObjectURL(file),
            }));
            setPendingPreviews(prev => [...prev, ...newPreviews]);
            props.onFilesChange?.(accepted);
        }
    };

    const removePending = (index: number) => {
        setPendingPreviews(prev => {
            const next = [...prev];
            URL.revokeObjectURL(next[index].url);
            next.splice(index, 1);
            return next;
        });
    };

    // Drag handlers
    const onDragEnter = (e: DragEvent) => {
        e.preventDefault();
        dragCounter++;
        setIsDragging(true);
    };
    const onDragLeave = (e: DragEvent) => {
        e.preventDefault();
        dragCounter--;
        if (dragCounter <= 0) {
            dragCounter = 0;
            setIsDragging(false);
        }
    };
    const onDragOver = (e: DragEvent) => {
        e.preventDefault();
    };
    const onDrop = (e: DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        dragCounter = 0;
        setIsDragging(false);
        if (e.dataTransfer?.files) {
            validateAndAddFiles(e.dataTransfer.files);
        }
    };

    const onFileInputChange = (e: Event) => {
        const input = e.currentTarget as HTMLInputElement;
        if (input.files && input.files.length > 0) {
            validateAndAddFiles(input.files);
        }
        // Reset input so same file can be selected again
        input.value = '';
    };

    return (
        <div class={cn("flex flex-col gap-3", props.class)}>
            {/* Label */}
            <Show when={props.label}>
                <label class="text-sm font-medium text-muted ml-1">
                    {props.label}
                </label>
            </Show>

            {/* Hidden native file input */}
            <input
                ref={fileInputRef}
                type="file"
                accept={acceptStr()}
                multiple={maxFiles() > 1 && !props.crop}
                class="sr-only"
                onChange={onFileInputChange}
                disabled={props.disabled}
            />

            {/* Dropzone */}
            <div
                role="button"
                tabIndex={0}
                onClick={() => !props.disabled && fileInputRef.click()}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInputRef.click(); } }}
                onDragEnter={onDragEnter}
                onDragLeave={onDragLeave}
                onDragOver={onDragOver}
                onDrop={onDrop}
                class={cn(
                    "relative flex flex-col items-center justify-center gap-3 p-6 min-h-40 rounded-2xl border-2 border-dashed transition-all duration-200 cursor-pointer group",
                    "bg-card-alt/50 border-border hover:border-primary/40 hover:bg-primary/5",
                    isDragging() && "border-primary bg-primary/10 scale-[1.02]",
                    props.disabled && "opacity-50 cursor-not-allowed",
                )}
            >
                <Show when={props.children} fallback={
                    <Show
                        when={maxFiles() === 1 && (props.existingUrls?.length || pendingPreviews().length) > 0}
                        fallback={
                            <>
                                {/* Upload icon */}
                                <div class="flex items-center justify-center w-12 h-12 rounded-xl bg-primary/10 text-primary group-hover:scale-110 transition-transform">
                                    <svg class="size-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width={1.5}>
                                        <path stroke-linecap="round" stroke-linejoin="round" d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5m-13.5-9L12 3m0 0 4.5 4.5M12 3v13.5" />
                                    </svg>
                                </div>
                                <div class="text-center">
                                    <p class="text-sm font-medium text-text">
                                        Arrastra imágenes aquí
                                    </p>
                                    <p class="text-xs text-muted mt-1">
                                        o haz clic para seleccionar
                                    </p>
                                </div>
                                <p class="text-[10px] text-muted/60">
                                    JPG, PNG, WebP • Máx. {(maxFileSize() / 1024 / 1024).toFixed(0)}MB • {maxFiles()} archivos
                                </p>
                            </>
                        }
                    >
                        {/* Single File Preview Content COVERING the Dropzone */}
                        <div class="absolute inset-0 w-full h-full">
                            <img
                                src={props.existingUrls?.[0] || pendingPreviews()[0]?.url}
                                class="w-full h-full object- rounded-2xl"
                                alt="Vista previa"
                            />
                            {/* Overlay on hover */}
                            <div class="absolute inset-0 bg-black/40 backdrop-blur-xs opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-2.5 rounded-2xl">
                                <span class="px-3 py-1.5 rounded-xl bg-surface text-text text-[11px] font-bold shadow-sm border border-border">
                                    Cambiar Imagen
                                </span>
                                <Show when={props.crop}>
                                    <button
                                        type="button"
                                        onClick={(e) => {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            const url = props.existingUrls?.[0] || pendingPreviews()[0]?.url;
                                            const file = pendingPreviews()[0]?.file;
                                            setCropFileName(file?.name || 'logo.png');
                                            setCropFileType(file?.type || 'image/png');
                                            if (file) setOriginalCropFile(file);
                                            setCropImageSrc(url);
                                            setIsOwnCropUrl(false);
                                            setIsCropping(true);
                                        }}
                                        class="p-2 rounded-xl bg-primary text-on-primary shadow-sm hover:bg-primary-strong transition-all hover:scale-105 active:scale-95 cursor-pointer flex items-center justify-center"
                                        title="Recortar / Ajustar"
                                    >
                                        <svg class="size-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width={2}>
                                            <path stroke-linecap="round" stroke-linejoin="round" d="M14.121 14.121L19 19m-7-7l7-7m-7 7l-2.879 2.879M12 12L9.121 9.121m0 5.758a3 3 0 10-4.243 4.243 3 3 0 004.243-4.243zm0-5.758a3 3 0 10-4.243-4.243 3 3 0 004.243 4.243z" />
                                        </svg>
                                    </button>
                                </Show>
                                <button
                                    type="button"
                                    onClick={(e) => {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        if (props.existingUrls?.length) {
                                            props.onRemoveUrl?.(props.existingUrls[0]);
                                        }
                                        if (pendingPreviews().length) {
                                            pendingPreviews().forEach(p => URL.revokeObjectURL(p.url));
                                            setPendingPreviews([]);
                                        }
                                    }}
                                    class="p-2 rounded-xl bg-danger text-white shadow-sm hover:bg-destructive transition-all hover:scale-105 active:scale-95 cursor-pointer flex items-center justify-center"
                                    title="Eliminar"
                                >
                                    <CloseIcon class="size-4" />
                                </button>
                            </div>
                        </div>
                    </Show>
                }>
                    {props.children}
                </Show>
            </div>

            {/* Existing URL previews */}
            <Show when={props.existingUrls && props.existingUrls.length > 0 && maxFiles() > 1}>
                <div class="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    <For each={props.existingUrls}>
                        {(url) => (
                            <div class="relative group/img rounded-xl overflow-hidden border border-border bg-card aspect-square">
                                <img
                                    src={url}
                                    alt="Vista previa"
                                    class="w-full h-full object-cover"
                                    loading="lazy"
                                />
                                <Show when={props.onRemoveUrl}>
                                    <button
                                        type="button"
                                        onClick={(e) => { e.stopPropagation(); props.onRemoveUrl?.(url); }}
                                        class="absolute top-1 right-1 p-1 rounded-lg bg-danger/90 text-white opacity-0 group-hover/img:opacity-100 transition-opacity hover:bg-danger cursor-pointer"
                                    >
                                        <CloseIcon class="size-3" />
                                    </button>
                                </Show>
                            </div>
                        )}
                    </For>
                </div>
            </Show>

            {/* New file previews (from pending uploads) */}
            <Show when={props.showPreview !== false && pendingPreviews().length > 0 && maxFiles() > 1}>
                <div class="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    <For each={pendingPreviews()}>
                        {(preview, index) => (
                            <div class="relative group/item rounded-xl overflow-hidden border border-primary/30 bg-card aspect-square">
                                <img
                                    src={preview.url}
                                    alt={preview.file.name}
                                    class="w-full h-full object-cover"
                                />
                                <button
                                    type="button"
                                    onClick={(e) => { e.stopPropagation(); removePending(index()); }}
                                    class="absolute top-1 right-1 p-1 rounded-lg bg-danger/90 text-white opacity-0 group-hover/item:opacity-100 transition-opacity hover:bg-danger cursor-pointer"
                                >
                                    <CloseIcon class="size-3" />
                                </button>
                                <div class="absolute bottom-0 inset-x-0 bg-linear-to-t from-black/60 to-transparent p-1.5">
                                    <span class="text-[10px] text-white truncate block">{preview.file.name}</span>
                                </div>
                            </div>
                        )}
                    </For>
                </div>
            </Show>

            {/* Ark UI Image Cropper Modal (Lazy-Loaded) */}
            <Show when={isCropping() && cropImageSrc()}>
                {(src) => (
                    <Suspense fallback={null}>
                        <ImageCropperDialog
                            src={src()}
                            cropShape={props.cropShape}
                            cropAspectRatio={props.cropAspectRatio}
                            lockAspectRatio={props.lockAspectRatio}
                            onClose={() => {
                                setIsCropping(false);
                                if (cropImageSrc() && isOwnCropUrl()) {
                                    URL.revokeObjectURL(cropImageSrc()!);
                                }
                                setCropImageSrc(null);
                            }}
                            onConfirm={(croppedBlob, cropData) => {
                                setIsCropping(false);
                                if (cropImageSrc() && isOwnCropUrl()) {
                                    URL.revokeObjectURL(cropImageSrc()!);
                                }
                                setCropImageSrc(null);

                                if (croppedBlob) {
                                    const webpName = cropFileName().replace(/\.[^/.]+$/, "") + ".webp";
                                    const previewFile = new File([croppedBlob], webpName, { type: 'image/webp' });
                                    const previewUrl = URL.createObjectURL(previewFile);

                                    if (maxFiles() === 1) {
                                        pendingPreviews().forEach(p => URL.revokeObjectURL(p.url));
                                        setPendingPreviews([{ file: previewFile, url: previewUrl }]);
                                    } else {
                                        setPendingPreviews(prev => [...prev, { file: previewFile, url: previewUrl }]);
                                    }
                                    
                                    // serverSideCrop: send original file + full coordinates (rotate/flip included)
                                    // client-side crop: send the already-cropped blob
                                    const fileToSend = props.serverSideCrop
                                        ? (originalCropFile() || previewFile)
                                        : previewFile;
                                    props.onFilesChange?.([fileToSend], cropData ?? undefined);
                                }
                            }}
                        />
                    </Suspense>
                )}
            </Show>
        </div>
    );
};

export default FileUploadDropzone;

