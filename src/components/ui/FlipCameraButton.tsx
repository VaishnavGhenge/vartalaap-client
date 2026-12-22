"use client";

import { SwitchCamera } from "lucide-react";

interface FlipCameraButtonProps {
    onClickFn: () => void;
    size?: "sm" | "md";
}

export function FlipCameraButton({ onClickFn, size = "md" }: FlipCameraButtonProps) {
    const dim = size === "sm" ? "h-8 w-8" : "size-11";
    const iconSize = size === "sm" ? "w-4 h-4" : "size-5";

    return (
        <button
            type="button"
            onClick={onClickFn}
            aria-label="Switch camera"
            title="Switch camera"
            className={`ctrl-btn ctrl-btn-on ${dim}`}
        >
            <SwitchCamera className={iconSize} aria-hidden="true" />
        </button>
    );
}
