import { useId } from "react";
import { Box, type SxProps, type Theme } from "@mui/material";

export interface CallBenchLogoProps {
  size?: number;
  sx?: SxProps<Theme>;
}
export function CallBenchLogo({ size = 32, sx = [] }: CallBenchLogoProps) {
  const id = useId();
  return (
    <Box
      component="svg"
      aria-hidden="true"
      viewBox="0 0 32 32"
      width={size}
      height={size}
      sx={[
        { filter: "none", flexShrink: 0 },
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      <defs>
        <linearGradient id={id} x2="0" y2="1">
          <stop stopColor="#E05226" />
          <stop offset=".5" stopColor="#CB3C12" />
          <stop offset="1" stopColor="#9A2B0C" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="10" fill={"url(#" + id + ")"} />
      <rect
        x="1"
        y="1"
        width="30"
        height="30"
        rx="9"
        fill="none"
        stroke="rgba(255, 255, 255, 0.34)"
      />
      {[7, 16, 12, 6].map((h, i) => (
        <rect
          key={i}
          x={7 + i * 5}
          y={16 - h / 2}
          width="3"
          height={h}
          rx="1.5"
          fill="white"
        />
      ))}
    </Box>
  );
}
