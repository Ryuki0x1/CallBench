import { useId } from "react";
import { Box, type SxProps, type Theme } from "@mui/material";

export interface PathSelectedCheckProps {
  size?: number;
  sx?: SxProps<Theme>;
}
export interface PathCardBadgeProps extends PathSelectedCheckProps {
  kind: "bridge" | "cli" | "replay";
  active?: boolean;
}
export function PathSelectedCheck({
  size = 22,
  sx = [],
}: PathSelectedCheckProps) {
  return (
    <Box
      component="svg"
      aria-hidden="true"
      viewBox="0 0 22 22"
      width={size}
      height={size}
      sx={Array.isArray(sx) ? sx : [sx]}
    >
      <circle cx="11" cy="11" r="10" fill="#CB3C12" stroke="#FFB88C" />
      <path
        d="m6.5 11 3 3 6-6"
        stroke="white"
        strokeWidth="2"
        strokeLinecap="round"
        fill="none"
      />
    </Box>
  );
}
export function PathCardBadge({
  kind,
  active,
  size = 52,
  sx = [],
}: PathCardBadgeProps) {
  const id = useId();
  return (
    <Box
      component="svg"
      aria-hidden="true"
      viewBox="0 0 52 52"
      width={size}
      height={size}
      sx={[
        (theme: Theme) => ({
          flexShrink: 0,
          borderRadius: "26%",
          color: "#9A2B0C",
          background: "linear-gradient(#FFF7F2, #F9DFD2)",
          boxShadow:
            "inset 0 1px #ffffff66,inset 0 -2px #7c20081c,0 2px 6px -2px #9a2b0c24" +
            (active ? ",0 0 0 1.5px #cb3c12" : ""),
          ...theme.applyStyles("dark", {
            color: "#FFD5B8",
            background: "linear-gradient(#2D211C, #1C1816)",
          }),
        }),
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      <defs>
        <linearGradient id={id}>
          <stop stopColor="#BC320C" />
          <stop offset=".36" stopColor="#FFB88C" />
          <stop offset=".75" stopColor="#E05226" />
          <stop offset="1" stopColor="#922307" />
        </linearGradient>
      </defs>
      <g
        stroke="currentColor"
        strokeWidth="2.7"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {kind === "bridge" ? (
          <>
            <path d="M21 19V10M31 19V10M26 31v5q0 6-7 6" strokeWidth="4" />
            <path
              d="M16 19h20v5a10 10 0 0 1-20 0Z"
              fill={"url(#" + id + ")"}
              stroke="#FFB88C"
              strokeWidth="1"
            />
            <path d="M15 19h22" stroke="#E05226" strokeWidth="4" />
          </>
        ) : kind === "cli" ? (
          <path d="m13 17 9 9-9 9m13 0h12" />
        ) : (
          <path d="M12 18q0-3 3-3h8l4 4h10q3 0 3 3v12q0 3-3 3H15q-3 0-3-3Z" />
        )}
      </g>
    </Box>
  );
}
