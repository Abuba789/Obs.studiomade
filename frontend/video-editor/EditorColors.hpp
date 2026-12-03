#pragma once

#include <QPalette>
#include <QVariant>
#include <QWidget>

namespace VideoEditor {
inline const QColor videoTrack("#215525");
inline const QColor audioTrack("#286c30");
inline const QColor subtitleTrack("#9be788");
inline const QColor playheadColor("#39ff14");

inline void ApplyEditorColors(QWidget &workspace)
{
	auto palette = workspace.palette();
	palette.setColor(QPalette::Window, QColor("#101410"));
	palette.setColor(QPalette::Base, QColor("#080a08"));
	palette.setColor(QPalette::AlternateBase, QColor("#181e19"));
	palette.setColor(QPalette::Button, QColor("#181e19"));
	palette.setColor(QPalette::Mid, QColor("#334537"));
	palette.setColor(QPalette::Highlight, QColor("#107c10"));
	palette.setColor(QPalette::Link, QColor("#70e070"));
	for (const auto role : {QPalette::WindowText, QPalette::Text, QPalette::ButtonText, QPalette::HighlightedText}) {
		palette.setColor(role, QColor("#f2f5f2"));
		palette.setColor(QPalette::Disabled, role, QColor("#929b92"));
	}
	workspace.setPalette(palette);
	workspace.setProperty("blackGreenWorkspace", true);
	workspace.setStyleSheet(QStringLiteral(
		"QWidget[blackGreenWorkspace=\"true\"], QStatusBar, QToolBar { background: #101410; }"
		"QGroupBox, QAbstractItemView, QGraphicsView { background-color: #080a08; }"
		"QGroupBox { border: 1px solid #334537; border-radius: 5px; }"
		"QLabel, QGroupBox, QAbstractItemView, QPushButton, QComboBox, QAbstractSpinBox, QLineEdit"
		" { color: #f2f5f2; selection-background-color: #107c10; }"
		"QPushButton, QToolButton, QComboBox, QAbstractSpinBox, QLineEdit, QTabBar::tab"
		" { background-color: #181e19; }"
		"QPushButton:hover, QToolButton:hover, QTabBar::tab:selected { background-color: #142b16; }"
		"QPushButton:disabled, QToolButton:disabled, QComboBox:disabled, QAbstractSpinBox:disabled,"
		" QLineEdit:disabled { color: #929b92; }"));
}
}
