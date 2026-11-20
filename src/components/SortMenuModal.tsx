import { Ionicons } from "@expo/vector-icons";
import React, { useCallback, useMemo, useState } from "react";
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";

export type SortField = "date" | "size" | "name";
export type SortDirection = "asc" | "desc";

export interface ButtonRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Якорь сортировки: передаются геометрия кнопки, весь расчёт позиции — внутри модалки. */
export interface SortAnchor {
  buttonRect: ButtonRect;
}

export interface SortMenuModalProps {
  visible: boolean;
  anchor: SortAnchor | null;
  sortField: SortField;
  sortDir: SortDirection;
  onChangeSort: (field: SortField, dir: SortDirection) => void;
  onClose: () => void;
}

/** Отступы от краёв экрана, чтобы меню никогда не уезжало за границу. */
const MARGIN = 12;
/** Максимальная высота меню с прокруткой — для маленьких экранов и крупного системного шрифта. */
const MENU_MAX_HEIGHT = 440;
const MIN_MENU_WIDTH = 260;
const MAX_MENU_WIDTH = 320;

const FIELD_ITEMS: {
  key: SortField;
  label: string;
  icon: "time-outline" | "layers-outline" | "text-outline";
}[] = [
  { key: "date", label: "Дата", icon: "time-outline" },
  { key: "size", label: "Размер", icon: "layers-outline" },
  { key: "name", label: "Имя", icon: "text-outline" },
];

const DIRECTION_OPTIONS: Record<
  SortField,
  { dir: SortDirection; label: string; icon: "arrow-down" | "arrow-up" }[]
> = {
  date: [
    { dir: "desc", label: "От новых к старым", icon: "arrow-down" },
    { dir: "asc", label: "От старых к новым", icon: "arrow-up" },
  ],
  size: [
    { dir: "desc", label: "От большего к меньшему", icon: "arrow-down" },
    { dir: "asc", label: "От меньшего к большему", icon: "arrow-up" },
  ],
  name: [
    { dir: "asc", label: "От А к Я (A → Z)", icon: "arrow-up" },
    { dir: "desc", label: "От Я к А (Z → A)", icon: "arrow-down" },
  ],
};

export function defaultDirectionForField(field: SortField): SortDirection {
  return field === "name" ? "asc" : "desc";
}

export function formatSortButtonLabel(field: SortField): string {
  if (field === "size") return "Размер";
  if (field === "name") return "Имя";
  return "Дата";
}

export default function SortMenuModal({
  visible,
  anchor,
  sortField,
  sortDir,
  onChangeSort,
  onClose,
}: SortMenuModalProps) {
  const dirOptions = DIRECTION_OPTIONS[sortField];
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  // Фактический размер меню измеряется после первого layout — до этого меню скрыто,
  // чтобы не было скачка позиции/размера.
  const [menuSize, setMenuSize] = useState<{ width: number; height: number } | null>(null);

  const maxMenuWidth = Math.min(MAX_MENU_WIDTH, screenWidth - MARGIN * 2);
  const measured = menuSize != null;

  const menuStyle = useMemo(() => {
    if (!anchor || !measured) return {};
    const { x, y, w, h } = anchor.buttonRect;
    const menuWidth = menuSize.width;
    const menuHeight = menuSize.height;
    // Минимальная ширина не должна превышать максимально допустимую для экрана,
    // иначе меню уедет за правый край на узких экранах.
    const minWidth = Math.min(MIN_MENU_WIDTH, maxMenuWidth);
    // По горизонтали: правый край меню по правому краю кнопки, зажатый в отступы от краёв экрана.
    const desiredLeft = x + w - menuWidth;
    const left = Math.max(
      MARGIN,
      Math.min(desiredLeft, screenWidth - menuWidth - MARGIN),
    );
    // По вертикали: меню ровно под кнопкой, зажатое так, чтобы не вылезать за низ экрана.
    const desiredTop = y + h + 6;
    const top = Math.max(
      MARGIN,
      Math.min(desiredTop, screenHeight - menuHeight - MARGIN),
    );
    return { top, left, minWidth };
  }, [anchor, measured, menuSize, maxMenuWidth, screenWidth, screenHeight]);

  const onMenuLayout = useCallback(
    (e: any) => {
      const { width, height } = e.nativeEvent.layout;
      if (width > 0 && height > 0) {
        setMenuSize((prev) =>
          prev && prev.width === width && prev.height === height
            ? prev
            : { width, height },
        );
      }
    },
    [],
  );

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <View style={styles.overlay}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        {anchor ? (
          <View
            style={[
              styles.menu,
              { maxWidth: maxMenuWidth, ...menuStyle, opacity: measured ? 1 : 0 },
            ]}
            onLayout={onMenuLayout}
          >
            <ScrollView
              style={styles.menuScroll}
              showsVerticalScrollIndicator={false}
              contentContainerStyle={styles.menuContent}
            >
              <View style={styles.header}>
                <Text style={styles.sectionTitle}>Сортировать по</Text>
                <Pressable onPress={onClose} hitSlop={8} style={styles.closeBtn}>
                  <Ionicons name="close" size={16} color="#8a96a8" />
                </Pressable>
              </View>

              {FIELD_ITEMS.map((item) => {
                const active = item.key === sortField;
                return (
                  <Pressable
                    key={item.key}
                    style={[styles.row, active && styles.rowActive]}
                    onPress={() => {
                      const nextDir = active
                        ? sortDir
                        : defaultDirectionForField(item.key);
                      onChangeSort(item.key, nextDir);
                    }}
                  >
                    <View style={styles.rowLeft}>
                      <Ionicons
                        name={item.icon}
                        size={16}
                        color={active ? "#4ea1ff" : "#a5b1c2"}
                      />
                      <Text
                        style={[styles.rowText, active && styles.rowTextActive]}
                        numberOfLines={1}
                      >
                        {item.label}
                      </Text>
                    </View>
                    {active ? (
                      <Ionicons name="checkmark" size={16} color="#4ea1ff" />
                    ) : null}
                  </Pressable>
                );
              })}

              <View style={styles.divider} />
              <Text style={styles.sectionTitle}>Направление</Text>

              {dirOptions.map((opt, idx) => {
                const active = opt.dir === sortDir;
                const isLast = idx === dirOptions.length - 1;
                return (
                  <Pressable
                    key={opt.dir}
                    style={[
                      styles.row,
                      active && styles.rowActive,
                      isLast && styles.rowLast,
                    ]}
                    onPress={() => {
                      onChangeSort(sortField, opt.dir);
                      onClose();
                    }}
                  >
                    <View style={styles.rowLeft}>
                      <Ionicons
                        name={opt.icon}
                        size={16}
                        color={active ? "#4ea1ff" : "#a5b1c2"}
                      />
                      <Text
                        style={[styles.rowText, active && styles.rowTextActive]}
                        numberOfLines={1}
                      >
                        {opt.label}
                      </Text>
                    </View>
                    {active ? (
                      <Ionicons name="checkmark" size={16} color="#4ea1ff" />
                    ) : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        ) : null}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.45)",
  },
  menu: {
    position: "absolute",
    backgroundColor: "#161c26",
    borderWidth: 1,
    borderColor: "#263040",
    borderRadius: 12,
    paddingTop: 8,
    paddingBottom: 14, // Видимый отступ под последней строкой (не обрезается overflow)
    elevation: 10,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.35,
    shadowRadius: 8,
    overflow: "hidden", // Чтобы подсветка строки не вылезала за скругление углов
  },
  menuScroll: {
    maxHeight: MENU_MAX_HEIGHT,
  },
  menuContent: {},
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingRight: 10,
  },
  closeBtn: {
    padding: 4,
  },
  sectionTitle: {
    color: "#8a96a8",
    fontSize: 11,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.4,
    paddingHorizontal: 14,
    paddingVertical: 5,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  rowLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    flexShrink: 1,
  },
  rowLast: {
    paddingBottom: 12, // Дополнительный комфортный отступ снизу последней строки
  },
  rowActive: {
    backgroundColor: "rgba(78, 161, 255, 0.12)",
  },
  rowText: {
    flexShrink: 1,
    color: "#e1e7ef",
    fontSize: 14,
  },
  rowTextActive: {
    color: "#ffffff",
    fontWeight: "600",
  },
  divider: {
    height: 1,
    backgroundColor: "#232a36",
    marginVertical: 6,
  },
});
